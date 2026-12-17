import {
  createContext,
  useContext,
  useEffect,
  useState,
  useCallback,
} from "react";
import type { ReactNode } from "react";
import { onAuthStateChanged, signInWithPopup, signOut } from "firebase/auth";
import type { User } from "firebase/auth";
import {
  doc,
  runTransaction,
  serverTimestamp,
  onSnapshot,
} from "firebase/firestore";
import { auth, googleProvider, db } from "../lib/firebase";
import { configurarAccesoReporteNotas } from "../utils/reporteNotasCache";
import { configurarAccesoCalificaciones } from "../utils/calificacionesCache";
import { configurarAccesoPanel } from "../utils/panelCache";
import { configurarAccesoEstudiantes } from "../utils/estudiantesCache";
import type { AppUser } from "../types";

interface AuthContextType {
  user: User | null;
  userData: AppUser | null;
  loading: boolean;
  authError: string | null;
  retryProfile: () => void;
  loginWithGoogle: () => Promise<void>;
  logout: () => Promise<void>;
  canDeleteUser: (targetUser: AppUser) => boolean;
}

const AuthContext = createContext<AuthContextType | null>(null);

interface AuthProviderProps {
  children: ReactNode;
}

export function AuthProvider({ children }: AuthProviderProps) {
  const [user, setUser] = useState<User | null>(null);
  const [userData, setUserData] = useState<AppUser | null>(null);
  const [loading, setLoading] = useState(true);
  const [authError, setAuthError] = useState<string | null>(null);
  const [retryVersion, setRetryVersion] = useState(0);

  const retryProfile = useCallback(() => setRetryVersion((v) => v + 1), []);

  useEffect(() => {
    let disposed = false;
    let profileTimer: ReturnType<typeof setTimeout> | undefined;
    let sessionVersion = 0;
    let unsubscribeProfile: (() => void) | undefined;

    const unsubscribeAuth = onAuthStateChanged(auth, (firebaseUser) => {
      const currentVersion = ++sessionVersion;
      clearTimeout(profileTimer);
      setAuthError(null);
      unsubscribeProfile?.();
      unsubscribeProfile = undefined;

      setUser(firebaseUser);
      configurarAccesoEstudiantes();
      configurarAccesoPanel();
      configurarAccesoCalificaciones();
      configurarAccesoReporteNotas();
      setUserData(null);
      setLoading(Boolean(firebaseUser));

      if (!firebaseUser) return;

      const isCurrentSession = () =>
        !disposed && currentVersion === sessionVersion;

      const limpiarAccesos = () => {
        configurarAccesoEstudiantes();
        configurarAccesoPanel();
        configurarAccesoCalificaciones();
        configurarAccesoReporteNotas();
      };

      // ✅ El perfil se ESCUCHA directamente. Si ya está en la caché del
      // dispositivo, el usuario entra al instante aunque la red esté lenta.
      // La transacción (que exige conexión al servidor) solo se usa la
      // primera vez, para crear el perfil de un usuario nuevo.
      const loadProfile = () => {
        const userRef = doc(db, "usuarios", firebaseUser.uid);
        let perfilVisto = false; // el documento existió en esta sesión
        let creando = false; // evita crear el perfil dos veces

        profileTimer = setTimeout(() => {
          if (!isCurrentSession()) return;
          setAuthError(
            "No se pudo verificar el perfil a tiempo. Revisa tu conexión y reintenta."
          );
          setLoading(false);
        }, 20000);

        const crearPerfilSiNoExiste = async () => {
          if (creando) return;
          creando = true;
          try {
            await runTransaction(db, async (transaction) => {
              const userSnap = await transaction.get(userRef);
              if (!isCurrentSession()) throw new Error("Sesión reemplazada");
              if (userSnap.exists()) return; // otro dispositivo ya lo creó
              transaction.set(userRef, {
                uid: firebaseUser.uid,
                email: firebaseUser.email ?? "",
                displayName: firebaseUser.displayName || "Nuevo Usuario",
                photoURL: firebaseUser.photoURL ?? null,
                role: "docente",
                status: "pending",
                gradosAsignados: [],
                tutorDe: [],
                nombreDocumento: "",
                createdAt: serverTimestamp(),
              });
            });
            // El listener recibirá el documento creado y continuará solo.
          } catch (error: unknown) {
            if (!isCurrentSession()) return;
            clearTimeout(profileTimer);
            setAuthError(
              "No se pudo crear tu perfil en el servidor. Comprueba tu conexión y reintenta."
            );
            console.error("Error al crear el perfil:", {
              error,
              path: userRef.path,
              projectId: db.app.options.projectId,
            });
            limpiarAccesos();
            setUserData(null);
            setLoading(false);
          }
        };

        unsubscribeProfile = onSnapshot(
          userRef,
          { includeMetadataChanges: true },
          (snapshot) => {
            if (!isCurrentSession()) return;
            // Ignoramos solo los estados con escrituras locales pendientes.
            if (snapshot.metadata.hasPendingWrites) return;

            if (!snapshot.exists()) {
              // La caché puede no tener aún el perfil: esperamos al servidor
              // antes de decidir que no existe.
              if (snapshot.metadata.fromCache) return;
              if (!perfilVisto) {
                // Usuario nuevo: se crea el perfil (estado "pending").
                void crearPerfilSiNoExiste();
                return;
              }
              // Existía y fue eliminado durante la sesión: no se recrea.
              clearTimeout(profileTimer);
              setAuthError(
                "No existe el perfil. Contacta al administrador; no se recreará durante esta sesión."
              );
              limpiarAccesos();
              setUserData(null);
              setLoading(false);
              return;
            }

            perfilVisto = true;
            clearTimeout(profileTimer);
            setAuthError(null);

            const data = snapshot.data();
            if (
              ![
                "pending",
                "active",
                "rejected",
                "blocked",
                "deleted",
              ].includes(data.status) ||
              !["docente", "super_admin"].includes(data.role)
            ) {
              limpiarAccesos();
              setUserData(null);
              setAuthError(
                "El perfil tiene un rol o estado no válido. Contacta al administrador."
              );
              setLoading(false);
              return;
            }

            configurarAccesoEstudiantes(firebaseUser.uid, data);
            configurarAccesoPanel(firebaseUser.uid, data);
            configurarAccesoCalificaciones(firebaseUser.uid, data);
            configurarAccesoReporteNotas(firebaseUser.uid, data);

            setUserData({
              uid: firebaseUser.uid,
              email: firebaseUser.email ?? "",
              displayName:
                data.displayName || firebaseUser.displayName || "Usuario",
              photoURL: firebaseUser.photoURL ?? null,
              role: data.role || "docente",
              status: data.status || "pending",
              gradosAsignados: data.gradosAsignados || [],
              tutorDe: data.tutorDe || [],
              nombreDocumento: data.nombreDocumento || "",
              createdAt: data.createdAt || new Date().toISOString(),
            });
            setLoading(false);
          },
          (error) => {
            if (!isCurrentSession()) return;
            clearTimeout(profileTimer);
            setAuthError(
              "No se pudo consultar tu perfil. Reintenta o contacta al administrador."
            );
            console.error("Error al escuchar el perfil:", {
              code: error.code,
              message: error.message,
              path: userRef.path,
              projectId: db.app.options.projectId,
            });
            limpiarAccesos();
            setUserData(null);
            setLoading(false);
          }
        );
      };

      loadProfile();
    });

    return () => {
      disposed = true;
      clearTimeout(profileTimer);
      sessionVersion++;
      configurarAccesoEstudiantes();
      configurarAccesoPanel();
      configurarAccesoCalificaciones();
      configurarAccesoReporteNotas();
      unsubscribeAuth();
      unsubscribeProfile?.();
    };
  }, [retryVersion]);

  // Los errores se re-lanzan para que Login muestre un mensaje claro.
  // Solo se ignora el clic repetido mientras la ventana ya está abierta.
  const loginWithGoogle = async () => {
    try {
      await signInWithPopup(auth, googleProvider);
    } catch (error: unknown) {
      const code = (error as { code?: string })?.code;
      if (code === "auth/cancelled-popup-request") return;
      throw error;
    }
  };

  const logout = async () => {
    await signOut(auth);
  };

  const canDeleteUser = useCallback(
    (targetUser: AppUser): boolean => {
      if (!userData) return false;
      if (userData.role === "super_admin") {
        return userData.uid !== targetUser.uid;
      }
      return false;
    },
    [userData]
  );

  return (
    <AuthContext.Provider
      value={{
        user,
        userData,
        loading,
        authError,
        retryProfile,
        loginWithGoogle,
        logout,
        canDeleteUser,
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

// eslint-disable-next-line react-refresh/only-export-components
export const useAuth = () => {
  const context = useContext(AuthContext);
  if (!context) throw new Error("useAuth debe usarse dentro de AuthProvider");
  return context;
};