import { useState, useCallback, useMemo } from "react";
import {
  collection,
  addDoc,
  deleteDoc,
  doc,
  updateDoc,
  writeBatch,
  serverTimestamp,
} from "firebase/firestore";
import { db } from "../lib/firebase";
import { useAuth } from "../context/AuthContext";
import { useData } from "../context/DataContext";
import type { Destreza, Ambito } from "../types";
import { claveAccesoEstudiantes } from "../utils/estudiantesCache";
import {
  useHorarioPanel,
  claveHorario,
  leerHorario,
} from "../utils/panelCache";
import Layout from "../components/Layout";
import {
  FaGraduationCap,
  FaCheck,
  FaSpinner,
  FaExclamationTriangle,
  FaBook,
  FaBookOpen,
  FaCheckCircle,
  FaTrash,
  FaPlus,
  FaTimes,
  FaTimesCircle,
  FaInfoCircle,
  FaQuestionCircle,
  FaClock,
  FaLock,
} from "react-icons/fa";

// ==================== CONFIGURACIÓN DE HORARIO ====================
const DIAS_SEMANA = [
  { id: 1, nombre: "Lun", nombreLargo: "Lunes" },
  { id: 2, nombre: "Mar", nombreLargo: "Martes" },
  { id: 3, nombre: "Mié", nombreLargo: "Miércoles" },
  { id: 4, nombre: "Jue", nombreLargo: "Jueves" },
  { id: 5, nombre: "Vie", nombreLargo: "Viernes" },
];
const HORAS_DIA = 7; // 1..7
const RECREO_DESPUES_DE_HORA = 4; // el recreo va entre la 4ta y 5ta hora
// Filas del horario: horas 1-7 + una fila RECREO (no asignable) entre 4 y 5
const FILAS_HORARIO: ({ tipo: "hora"; hora: number } | { tipo: "recreo" })[] =
  [];
for (let h = 1; h <= HORAS_DIA; h++) {
  FILAS_HORARIO.push({ tipo: "hora", hora: h });
  if (h === RECREO_DESPUES_DE_HORA) FILAS_HORARIO.push({ tipo: "recreo" });
}

interface BloqueHorario {
  dia: number; // 1..5
  horas: number[]; // 1..7
}
interface Asignatura {
  id?: string;
  docenteId: string;
  gradoId: string;
  destrezaId: string;
  horario?: BloqueHorario[];
}
interface Toast {
  id: string;
  type: "success" | "error" | "warning" | "info";
  title: string;
  message?: string;
}
interface ConfirmModalState {
  isOpen: boolean;
  title: string;
  message: string;
  confirmText?: string;
  cancelText?: string;
  confirmColor?: string;
  icon?: React.ComponentType<{ className?: string }>;
  onConfirm: () => void;
  onCancel: () => void;
}

// ✅ Estado de cada celda del horario semanal
type EstadoCelda =
  | { tipo: "libre" }
  | { tipo: "mia"; asignacion: Asignatura; nombreMateria: string }
  | { tipo: "otro_docente"; nombreMateria: string; nombreDocente: string }
  | { tipo: "mio_otro_grado"; nombreMateria: string; etiquetaGrado: string };

const claveCelda = (dia: number, hora: number) => `${dia}-${hora}`;
const horasDe = (a: Asignatura) =>
  (a.horario || []).reduce((s, b) => s + b.horas.length, 0);

export default function MiHorario() {
  const { user, userData } = useAuth();
  const { grados, destrezas, ambitos, anioActivo, nombresDocentes, ready } =
    useData();
  const [saving, setSaving] = useState(false);
  const [selectedGradoId, setSelectedGradoId] = useState<string>("");
  const [celdaSeleccionada, setCeldaSeleccionada] = useState<{
    dia: number;
    hora: number;
  } | null>(null);
  const [toasts, setToasts] = useState<Toast[]>([]);
  const [confirmModal, setConfirmModal] = useState<ConfirmModalState>({
    isOpen: false,
    title: "",
    message: "",
    onConfirm: () => { },
    onCancel: () => { },
  });

  const gradosFiltrados = useMemo(() => {
    if (userData?.role === "docente") {
      const asignados = new Set(userData.gradosAsignados || []);
      return grados.filter((g) => asignados.has(g.id));
    }
    return grados;
  }, [grados, userData]);
  const gradoEfectivoId = gradosFiltrados.some((g) => g.id === selectedGradoId)
    ? selectedGradoId
    : gradosFiltrados[0]?.id || "";

  // ==================== DATOS (caché compartida con el panel) ====================
  const acceso = claveAccesoEstudiantes(user?.uid, userData);
  const propias = useHorarioPanel(
    acceso,
    anioActivo?.id || "",
    "propias",
    user?.uid || "",
  );
  const delGrado = useHorarioPanel(
    acceso,
    anioActivo?.id || "",
    "grado",
    gradoEfectivoId,
  );
  const asignaturas = propias.items as Asignatura[]; // mías, en TODOS los grados
  const asignaturasGrado = delGrado.items as Asignatura[]; // del grado, de TODOS los docentes
  const puedeEditar =
    propias.listo &&
    delGrado.listo &&
    !propias.desdeCache &&
    !delGrado.desdeCache;
  const leerPropias = () =>
    leerHorario(
      claveHorario(acceso, anioActivo?.id || "", "propias", user?.uid || ""),
    ).items as Asignatura[];
  const leerDelGrado = () =>
    leerHorario(
      claveHorario(acceso, anioActivo?.id || "", "grado", gradoEfectivoId),
    ).items as Asignatura[];
  const datosVigentes = () => {
    const a = leerHorario(
      claveHorario(acceso, anioActivo?.id || "", "propias", user?.uid || ""),
    );
    const g = leerHorario(
      claveHorario(acceso, anioActivo?.id || "", "grado", gradoEfectivoId),
    );
    return a.listo && g.listo && !a.desdeCache && !g.desdeCache;
  };

  // ==================== TOASTS Y CONFIRMACIÓN ====================
  const mostrarToast = useCallback(
    (type: Toast["type"], title: string, message?: string, duration = 4000) => {
      const id = `toast-${Date.now()}-${Math.random()}`;
      setToasts((prev) => [...prev, { id, type, title, message }]);
      setTimeout(() => {
        setToasts((prev) => prev.filter((t) => t.id !== id));
      }, duration);
    },
    [],
  );
  const cerrarToast = useCallback((id: string) => {
    setToasts((prev) => prev.filter((t) => t.id !== id));
  }, []);
  const confirmar = useCallback(
    (
      title: string,
      message: string,
      options?: {
        confirmText?: string;
        cancelText?: string;
        confirmColor?: string;
        icon?: React.ComponentType<{ className?: string }>;
      },
    ): Promise<boolean> =>
      new Promise((resolve) => {
        setConfirmModal({
          isOpen: true,
          title,
          message,
          confirmText: options?.confirmText || "Confirmar",
          cancelText: options?.cancelText || "Cancelar",
          confirmColor:
            options?.confirmColor || "bg-[#C93F45] hover:bg-[#AD3038]",
          icon: options?.icon || FaQuestionCircle,
          onConfirm: () => {
            setConfirmModal((prev) => ({ ...prev, isOpen: false }));
            resolve(true);
          },
          onCancel: () => {
            setConfirmModal((prev) => ({ ...prev, isOpen: false }));
            resolve(false);
          },
        });
      }),
    [],
  );

  // ==================== HELPERS ====================
  const nombreMateria = useCallback(
    (destrezaId: string) =>
      destrezas.find((d) => d.id === destrezaId)?.nombre || "Materia",
    [destrezas],
  );
  const etiquetaGrado = useCallback(
    (gradoId: string) => {
      const g = grados.find((x) => x.id === gradoId);
      return g ? `${g.nombre} - ${g.paralelo}` : "otro grado";
    },
    [grados],
  );
  const getAmbitoNombre = (ambitoId: string): string =>
    ambitos.find((a) => a.id === ambitoId)?.nombre || "Sin ámbito";
  const esGradoInicial = (gradoNombre: string): boolean => {
    const n = gradoNombre.toLowerCase();
    return (
      n.includes("inicial 1") ||
      n.includes("inicial 2") ||
      n.includes("preparatoria")
    );
  };

  // ==================== MAPAS DE OCUPACIÓN ====================
  // ✅ Bloques ocupados por MÍ en TODOS los grados (para no dictar dos clases a la vez)
  const ocupacionDocente = useMemo(() => {
    const mapa = new Map<
      string,
      { asignacionId?: string; gradoId: string; destrezaId: string }
    >();
    asignaturas.forEach((a) => {
      (a.horario || []).forEach((b) =>
        b.horas.forEach((hora) =>
          mapa.set(claveCelda(b.dia, hora), {
            asignacionId: a.id,
            gradoId: a.gradoId,
            destrezaId: a.destrezaId,
          }),
        ),
      );
    });
    return mapa;
  }, [asignaturas]);

  // ✅ Bloques ocupados en el GRADO actual por OTROS docentes
  const ocupacionGrado = useMemo(() => {
    const mapa = new Map<string, { docenteId: string; destrezaId: string }>();
    asignaturasGrado.forEach((a) => {
      if (a.docenteId === user?.uid) return;
      (a.horario || []).forEach((b) =>
        b.horas.forEach((hora) =>
          mapa.set(claveCelda(b.dia, hora), {
            docenteId: a.docenteId,
            destrezaId: a.destrezaId,
          }),
        ),
      );
    });
    return mapa;
  }, [asignaturasGrado, user?.uid]);

  // ==================== MATERIAS ====================
  const misMaterias = useMemo(
    () => asignaturas.filter((a) => a.gradoId === gradoEfectivoId),
    [asignaturas, gradoEfectivoId],
  );

  const destrezasDelGrado = useMemo(() => {
    if (!gradoEfectivoId) return [];
    const ambitosDelGrado = new Set(
      ambitos.filter((a) => a.gradoId === gradoEfectivoId).map((a) => a.id),
    );
    return destrezas.filter((d) => ambitosDelGrado.has(d.ambitoId));
  }, [gradoEfectivoId, ambitos, destrezas]);

  // ✅ Disponibles = las que NADIE tiene todavía en este grado
  const destrezasDisponibles = useMemo(() => {
    const tomadas = new Set([
      ...misMaterias.map((a) => a.destrezaId),
      ...asignaturasGrado.map((a) => a.destrezaId),
    ]);
    return destrezasDelGrado.filter((d) => !tomadas.has(d.id));
  }, [destrezasDelGrado, misMaterias, asignaturasGrado]);

  const destrezasPorAmbito = useMemo(() => {
    const grupos: Record<string, { ambito: Ambito; destrezas: Destreza[] }> =
      {};
    destrezasDisponibles.forEach((destreza) => {
      const ambito = ambitos.find((a) => a.id === destreza.ambitoId);
      if (!ambito) return;
      if (!grupos[ambito.id]) grupos[ambito.id] = { ambito, destrezas: [] };
      grupos[ambito.id].destrezas.push(destreza);
    });
    return Object.values(grupos);
  }, [destrezasDisponibles, ambitos]);

  // Horas en este grado y carga total en todos mis grados
  const horasEnGrado = misMaterias.reduce((acc, a) => acc + horasDe(a), 0);
  const cargaTotal = asignaturas.reduce((acc, a) => acc + horasDe(a), 0);

  // ==================== ESTADO DE CADA CELDA ====================
  const getEstadoCelda = (dia: number, hora: number): EstadoCelda => {
    const clave = claveCelda(dia, hora);
    const mia = misMaterias.find((a) =>
      (a.horario || []).some((b) => b.dia === dia && b.horas.includes(hora)),
    );
    if (mia)
      return {
        tipo: "mia",
        asignacion: mia,
        nombreMateria: nombreMateria(mia.destrezaId),
      };
    const delOtro = ocupacionGrado.get(clave);
    if (delOtro)
      return {
        tipo: "otro_docente",
        nombreMateria: nombreMateria(delOtro.destrezaId),
        nombreDocente: nombresDocentes[delOtro.docenteId] || "otro docente",
      };
    const miaOtroGrado = ocupacionDocente.get(clave);
    if (miaOtroGrado && miaOtroGrado.gradoId !== gradoEfectivoId)
      return {
        tipo: "mio_otro_grado",
        nombreMateria: nombreMateria(miaOtroGrado.destrezaId),
        etiquetaGrado: etiquetaGrado(miaOtroGrado.gradoId),
      };
    return { tipo: "libre" };
  };

  // ==================== ACCIONES ====================
  const verificarDisponibilidad = (destrezaId: string): boolean => {
    if (
      leerPropias().some(
        (a) => a.gradoId === gradoEfectivoId && a.destrezaId === destrezaId,
      )
    )
      return true;
    return !leerDelGrado().some(
      (a) => a.destrezaId === destrezaId && a.docenteId !== user?.uid,
    );
  };

  const asignarMateria = async (destrezaId: string) => {
    if (
      !puedeEditar ||
      saving ||
      !user?.uid ||
      !anioActivo?.id ||
      !gradoEfectivoId
    )
      return;
    if (!verificarDisponibilidad(destrezaId)) {
      mostrarToast(
        "warning",
        "Materia no disponible",
        "Esta materia ya está asignada a otro docente en este grado.",
      );
      return;
    }
    setSaving(true);
    try {
      await addDoc(collection(db, "asignaturasDocente"), {
        docenteId: user.uid,
        gradoId: gradoEfectivoId,
        destrezaId,
        anioLectivoId: anioActivo.id,
        activo: true,
        horario: [], // el docente elige las horas en el horario semanal
        createdAt: serverTimestamp(),
      });
      mostrarToast(
        "success",
        "Materia agregada",
        `"${nombreMateria(destrezaId)}" se agregó. Ahora haz clic en las celdas libres del horario para darle sus horas.`,
        5000,
      );
    } catch (error) {
      console.error("Error asignando materia:", error);
      mostrarToast(
        "error",
        "Error al asignar",
        "No se pudo asignar la materia. Intenta nuevamente.",
      );
    } finally {
      setSaving(false);
    }
  };

  const asignarTodasDelAmbito = async (ambitoId: string) => {
    if (
      !puedeEditar ||
      saving ||
      !user?.uid ||
      !anioActivo?.id ||
      !gradoEfectivoId
    )
      return;
    const grupo = destrezasPorAmbito.find((g) => g.ambito.id === ambitoId);
    if (!grupo) return;
    const confirmado = await confirmar(
      `Asignar destrezas de "${grupo.ambito.nombre}"`,
      `¿Asignar las ${grupo.destrezas.length} destreza(s) de este ámbito a tu horario en este grado? Las destrezas ya asignadas a otro docente se omitirán.`,
      {
        confirmText: "Sí, asignar",
        confirmColor: "bg-[#244563] hover:bg-[#1B354D]",
        icon: FaPlus,
      },
    );
    if (!confirmado || !datosVigentes()) return;
    setSaving(true);
    try {
      const batch = writeBatch(db);
      let asignadas = 0;
      let omitidas = 0;
      for (const destreza of grupo.destrezas) {
        const yaMia = leerPropias().some(
          (a) => a.gradoId === gradoEfectivoId && a.destrezaId === destreza.id,
        );
        if (yaMia || !verificarDisponibilidad(destreza.id)) {
          omitidas++;
          continue;
        }
        batch.set(doc(collection(db, "asignaturasDocente")), {
          docenteId: user.uid,
          gradoId: gradoEfectivoId,
          destrezaId: destreza.id,
          anioLectivoId: anioActivo.id,
          activo: true,
          horario: [],
          createdAt: serverTimestamp(),
        });
        asignadas++;
      }
      if (asignadas > 0) await batch.commit();
      let mensaje = `Se asignaron ${asignadas} destreza(s) correctamente.`;
      if (omitidas > 0) mensaje += ` ${omitidas} omitida(s) (ya estaban asignadas).`;
      mostrarToast("success", "Asignación completada", mensaje, 6000);
    } catch (error) {
      console.error("Error asignando todas las destrezas del ámbito:", error);
      mostrarToast(
        "error",
        "Error al asignar",
        "No se pudieron asignar las destrezas del ámbito.",
      );
    } finally {
      setSaving(false);
    }
  };

  const removerMateria = async (asignacion: Asignatura) => {
    if (!puedeEditar || saving || !asignacion.id) return;
    const nombre = nombreMateria(asignacion.destrezaId);
    const horas = horasDe(asignacion);
    const confirmado = await confirmar(
      "Quitar materia",
      `¿Quitar "${nombre}" de tu horario en este grado?${horas > 0 ? `\n\nSe liberarán sus ${horas} hora(s) semanales.` : ""
      }\n\nPodrás volver a agregarla después si lo necesitas.`,
      { confirmText: "Sí, quitar", icon: FaTrash },
    );
    if (!confirmado || !datosVigentes()) return;
    setSaving(true);
    try {
      await deleteDoc(doc(db, "asignaturasDocente", asignacion.id));
      mostrarToast("success", "Materia removida", `"${nombre}" se quitó.`);
    } catch (error) {
      console.error("Error removiendo materia:", error);
      mostrarToast(
        "error",
        "Error al remover",
        "No se pudo quitar la materia del horario.",
      );
    } finally {
      setSaving(false);
    }
  };

  const guardarHorario = async (
    asignacionId: string,
    nuevoHorario: BloqueHorario[],
    errorMsg: string,
  ) => {
    setSaving(true);
    try {
      await updateDoc(doc(db, "asignaturasDocente", asignacionId), {
        horario: nuevoHorario,
      });
      setCeldaSeleccionada(null);
    } catch (error) {
      console.error(errorMsg, error);
      mostrarToast("error", "Error", errorMsg);
    } finally {
      setSaving(false);
    }
  };

  // ✅ Asignar una materia mía a una celda libre (valida conflictos)
  const handleAsignarHora = async (
    asignacion: Asignatura,
    dia: number,
    hora: number,
  ) => {
    if (!puedeEditar || saving || !asignacion.id) return;
    const clave = claveCelda(dia, hora);
    const ocupadoDocente = ocupacionDocente.get(clave);
    if (ocupadoDocente && ocupadoDocente.asignacionId !== asignacion.id) {
      mostrarToast(
        "warning",
        "Ya tienes clase en ese bloque",
        `Dictas "${nombreMateria(ocupadoDocente.destrezaId)}" en ${etiquetaGrado(ocupadoDocente.gradoId)} a esa hora.`,
        5000,
      );
      return;
    }
    const ocupadoGrado = ocupacionGrado.get(clave);
    if (ocupadoGrado) {
      mostrarToast(
        "warning",
        "Bloque ocupado",
        `Este grado ya tiene "${nombreMateria(ocupadoGrado.destrezaId)}" con ${nombresDocentes[ocupadoGrado.docenteId] || "otro docente"} a esa hora.`,
        5000,
      );
      return;
    }
    const horarioActual = asignacion.horario || [];
    const bloqueDia = horarioActual.find((b) => b.dia === dia);
    if (bloqueDia?.horas.includes(hora)) return;
    const nuevoHorario = bloqueDia
      ? horarioActual.map((b) =>
        b.dia === dia
          ? { ...b, horas: [...b.horas, hora].sort((x, y) => x - y) }
          : b,
      )
      : [...horarioActual, { dia, horas: [hora] }].sort((x, y) => x.dia - y.dia);
    await guardarHorario(asignacion.id, nuevoHorario, "No se pudo asignar la hora.");
  };

  // ✅ Quitar mi materia de una celda
  const handleQuitarHora = async (
    asignacion: Asignatura,
    dia: number,
    hora: number,
  ) => {
    if (!puedeEditar || saving || !asignacion.id) return;
    const nuevoHorario = (asignacion.horario || [])
      .map((b) =>
        b.dia === dia ? { ...b, horas: b.horas.filter((h) => h !== hora) } : b,
      )
      .filter((b) => b.horas.length > 0);
    await guardarHorario(asignacion.id, nuevoHorario, "No se pudo quitar la hora.");
  };

  // ✅ Clic en una celda: bloqueadas avisan; mías o libres abren el modal
  const handleClickCelda = (dia: number, hora: number) => {
    const estado = getEstadoCelda(dia, hora);
    if (estado.tipo === "mio_otro_grado") {
      mostrarToast(
        "warning",
        "Bloque ocupado",
        `Dictas "${estado.nombreMateria}" en ${estado.etiquetaGrado} a esa hora.`,
        5000,
      );
      return;
    }
    if (estado.tipo === "otro_docente") {
      mostrarToast(
        "warning",
        "Bloque ocupado",
        `"${estado.nombreMateria}" con ${estado.nombreDocente}.`,
        5000,
      );
      return;
    }
    if (!puedeEditar) return;
    setCeldaSeleccionada({ dia, hora });
  };

  // ==================== ESTILOS ====================
  const toastConfig = {
    success: {
      bg: "bg-[#EAF0F6] border-[#6687A5]",
      iconBg: "bg-[#244563]",
      titleColor: "text-[#173047]",
      msgColor: "text-[#1B354D]",
      icon: FaCheckCircle,
    },
    error: {
      bg: "bg-red-50 border-red-400",
      iconBg: "bg-[#C93F45]",
      titleColor: "text-red-900",
      msgColor: "text-[#AD3038]",
      icon: FaTimesCircle,
    },
    warning: {
      bg: "bg-yellow-50 border-yellow-400",
      iconBg: "bg-yellow-500",
      titleColor: "text-yellow-900",
      msgColor: "text-yellow-700",
      icon: FaExclamationTriangle,
    },
    info: {
      bg: "bg-[#EAF0F6] border-[#6687A5]",
      iconBg: "bg-[#244563]",
      titleColor: "text-[#173047]",
      msgColor: "text-[#1B354D]",
      icon: FaInfoCircle,
    },
  };
  const ConfirmIcon = confirmModal.icon || FaQuestionCircle;
  const botonPrimario =
    "min-h-8 inline-flex items-center justify-center gap-1.5 px-3 rounded-md text-[10px] font-semibold bg-[#244563] hover:bg-[#1B354D] text-white transition-colors disabled:opacity-50 disabled:cursor-not-allowed shrink-0 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40";

  if (!ready) {
    return (
      <Layout>
        <div className="flex items-center justify-center py-10">
          <FaSpinner className="animate-spin text-2xl text-[#244563]" />
        </div>
      </Layout>
    );
  }
  if (!anioActivo) {
    return (
      <Layout>
        <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 text-center">
          <FaExclamationTriangle className="text-yellow-600 text-2xl mx-auto mb-3" />
          <p className="text-yellow-800">No hay año lectivo activo</p>
        </div>
      </Layout>
    );
  }

  const gradoActual = gradosFiltrados.find((g) => g.id === gradoEfectivoId);
  const esInicialOPreparatoria = gradoActual
    ? esGradoInicial(gradoActual.nombre)
    : false;

  // ==================== CELDA DEL HORARIO ====================
  const renderCelda = (dia: (typeof DIAS_SEMANA)[number], hora: number) => {
    const estado = getEstadoCelda(dia.id, hora);
    const base =
      "h-14 w-full min-w-0 rounded-md border transition-colors text-[10px] font-bold flex flex-col items-center justify-center p-1 leading-tight break-words focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40";
    const etiqueta = `${dia.nombreLargo} ${hora}ª hora`;
    if (estado.tipo === "mia") {
      return (
        <button
          key={hora}
          onClick={() => handleClickCelda(dia.id, hora)}
          disabled={saving || !puedeEditar}
          className={`${base} bg-[#244563] text-white border-[#244563] shadow-sm hover:bg-[#1B354D] disabled:opacity-60`}
          title={`${etiqueta} · ${estado.nombreMateria} — clic para quitar`}
        >
          <span className="line-clamp-2 w-full text-center px-0.5">
            {estado.nombreMateria}
          </span>
        </button>
      );
    }
    if (estado.tipo === "mio_otro_grado") {
      return (
        <button
          key={hora}
          onClick={() => handleClickCelda(dia.id, hora)}
          className={`${base} bg-amber-50 text-amber-700 border-amber-200 cursor-not-allowed`}
          title={`${etiqueta} · Ocupado: ${estado.nombreMateria} en ${estado.etiquetaGrado}`}
        >
          <FaLock className="text-[9px] mb-0.5" />
          <span className="line-clamp-2 w-full text-center px-0.5">
            {estado.etiquetaGrado}
          </span>
        </button>
      );
    }
    if (estado.tipo === "otro_docente") {
      return (
        <button
          key={hora}
          onClick={() => handleClickCelda(dia.id, hora)}
          className={`${base} bg-purple-50 text-purple-700 border-purple-200 cursor-not-allowed`}
          title={`${etiqueta} · ${estado.nombreMateria} — ${estado.nombreDocente}`}
        >
          <FaLock className="text-[9px] mb-0.5" />
          <span className="line-clamp-2 w-full text-center px-0.5">
            {estado.nombreMateria}
          </span>
        </button>
      );
    }
    return (
      <button
        key={hora}
        onClick={() => handleClickCelda(dia.id, hora)}
        disabled={saving || !puedeEditar}
        className={`${base} bg-[#ECEFF3] text-[#BFC9D4] border-[#D8DEE6] hover:border-[#244563] hover:bg-[#EAF0F6] hover:text-[#244563] disabled:opacity-50 disabled:cursor-not-allowed`}
        title={`${etiqueta} · clic para asignar`}
      >
        <FaPlus className="text-[12px]" />
      </button>
    );
  };

  // ==================== MODAL DE CELDA ====================
  const renderModalCelda = () => {
    if (!celdaSeleccionada) return null;
    const { dia, hora } = celdaSeleccionada;
    const estado = getEstadoCelda(dia, hora);
    const diaInfo = DIAS_SEMANA.find((d) => d.id === dia);
    const etiquetaBloque = `${diaInfo?.nombreLargo} · ${hora}ª hora`;
    const cerrar = () => setCeldaSeleccionada(null);

    let contenido: React.ReactNode;
    if (estado.tipo === "mia") {
      contenido = (
        <div className="text-center space-y-3 py-2">
          <div className="w-12 h-12 bg-[#EAF0F6] text-[#244563] rounded-full flex items-center justify-center mx-auto">
            <FaBookOpen className="text-lg" />
          </div>
          <div>
            <h4 className="text-sm font-semibold text-[#273444]">
              {estado.nombreMateria}
            </h4>
            <p className="text-[11px] text-[#64748B]">{etiquetaBloque}</p>
          </div>
          <div className="flex flex-col gap-2 pt-1">
            <button
              onClick={() => handleQuitarHora(estado.asignacion, dia, hora)}
              disabled={saving}
              className="min-h-8 w-full rounded-md border border-red-200 bg-red-50 px-4 py-2 text-[11px] font-semibold text-[#C93F45] transition-colors hover:bg-red-100 disabled:opacity-50"
            >
              {saving ? "Procesando…" : "Quitar esta materia de la celda"}
            </button>
            <button
              onClick={cerrar}
              className="min-h-8 w-full rounded-md bg-[#ECEFF3] px-4 py-2 text-[11px] font-semibold text-[#4B5563] transition-colors hover:bg-[#D8DEE6]"
            >
              Cancelar
            </button>
          </div>
        </div>
      );
    } else if (estado.tipo !== "libre") {
      // Por si la celda se ocupó mientras el modal estaba abierto
      contenido = (
        <div className="text-center space-y-3 py-2">
          <div className="w-12 h-12 bg-amber-100 text-amber-600 rounded-full flex items-center justify-center mx-auto">
            <FaExclamationTriangle className="text-lg" />
          </div>
          <h4 className="text-sm font-semibold text-[#273444]">
            Bloque no disponible
          </h4>
          <p className="text-[11px] text-[#64748B]">
            {estado.tipo === "mio_otro_grado"
              ? `Ya dictas "${estado.nombreMateria}" en ${estado.etiquetaGrado} (${etiquetaBloque}).`
              : `"${estado.nombreMateria}" ya está asignada a ${estado.nombreDocente} (${etiquetaBloque}).`}
          </p>
          <button
            onClick={cerrar}
            className="min-h-8 w-full rounded-md bg-[#ECEFF3] px-4 py-2 text-[11px] font-semibold text-[#4B5563] transition-colors hover:bg-[#D8DEE6]"
          >
            Entendido
          </button>
        </div>
      );
    } else {
      contenido = (
        <div className="space-y-3">
          <p className="text-[11px] text-[#64748B] text-center">
            Selecciona la materia para <strong>{etiquetaBloque}</strong>.
          </p>
          <div className="space-y-2 max-h-72 overflow-y-auto">
            {misMaterias.map((asignacion) => (
              <button
                key={asignacion.id}
                onClick={() => handleAsignarHora(asignacion, dia, hora)}
                disabled={saving}
                className="w-full flex items-center justify-between gap-2 p-2.5 bg-[#ECEFF3] border border-[#D8DEE6] rounded-md hover:border-[#244563] hover:bg-[#EAF0F6] transition-colors text-left disabled:opacity-50"
              >
                <span className="min-w-0">
                  <span className="block truncate text-[11px] font-semibold text-[#273444]">
                    {nombreMateria(asignacion.destrezaId)}
                  </span>
                  <span className="block text-[10px] text-[#64748B]">
                    {horasDe(asignacion)} h/sem
                  </span>
                </span>
                <FaPlus className="text-[10px] text-[#244563] shrink-0" />
              </button>
            ))}
            {misMaterias.length === 0 && (
              <p className="text-[11px] text-[#64748B] text-center py-4">
                No tienes materias en este grado. Agrégalas desde el panel
                “Agregar materias”.
              </p>
            )}
          </div>
          <div className="flex justify-end pt-1">
            <button
              onClick={cerrar}
              className="min-h-8 rounded-md bg-[#ECEFF3] px-4 text-[11px] font-semibold text-[#4B5563] transition-colors hover:bg-[#D8DEE6]"
            >
              Cancelar
            </button>
          </div>
        </div>
      );
    }

    return (
      <div
        className="fixed inset-0 z-100 flex items-center justify-center bg-[#111827]/40 p-3 backdrop-blur-[2px]"
        onClick={(e) => {
          if (e.target === e.currentTarget) cerrar();
        }}
      >
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="modal-celda-titulo"
          className="w-full max-w-md overflow-hidden rounded-lg border border-[#D8DEE6] bg-white shadow-[0_20px_50px_-28px_rgba(15,23,42,0.40)]"
        >
          <div className="flex items-center justify-between border-b border-[#E4E8EE] px-4 py-3">
            <h3
              id="modal-celda-titulo"
              className="text-sm font-semibold text-[#273444]"
            >
              {estado.tipo === "mia" ? "Bloque asignado" : "Asignar materia"}
            </h3>
            <button
              onClick={cerrar}
              aria-label="Cerrar"
              className="flex h-8 w-8 items-center justify-center rounded-md text-[#6B7280] hover:bg-[#ECEFF3]"
            >
              <FaTimes className="text-sm" />
            </button>
          </div>
          <div className="p-4">{contenido}</div>
        </div>
      </div>
    );
  };

  return (
    <Layout railMinimizado anchoCompleto>
      <div className="space-y-3">
        {propias.error || delGrado.error ? (
          <div
            role="alert"
            className="rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800"
          >
            No se pudo consultar el horario. Comprueba la conexión y los
            permisos.
            <button
              className="ml-3 underline"
              onClick={() => {
                propias.reintentar();
                delGrado.reintentar();
              }}
            >
              Reintentar
            </button>
          </div>
        ) : !puedeEditar && gradoEfectivoId ? (
          <p className="text-xs text-slate-600">
            Verificando el horario antes de permitir cambios…
          </p>
        ) : null}

        {/* ============ GRADOS + CARGA TOTAL ============ */}
        {gradosFiltrados.length > 0 && (
          <div className="rounded-lg border border-[#D8DEE6] bg-[#ECEFF3] px-2.5 py-2">
            <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
              <h3 className="text-[10px] font-semibold text-[#64748B] flex items-center gap-1.5">
                <FaGraduationCap className="text-[#244563]" />
                Mis grados asignados
              </h3>
              <span className="inline-flex items-center gap-1 rounded-full border border-[#C8D6E5] bg-white px-2.5 py-0.5 text-[10px] font-bold text-[#244563]">
                <FaClock className="text-[9px]" />
                Carga total: {cargaTotal} h/semana
              </span>
            </div>
            <div className="flex flex-wrap gap-2">
              {gradosFiltrados.map((grado) => {
                const horasGrado = asignaturas
                  .filter((a) => a.gradoId === grado.id)
                  .reduce((s, a) => s + horasDe(a), 0);
                const esInicial = esGradoInicial(grado.nombre);
                const activo = gradoEfectivoId === grado.id;
                return (
                  <button
                    key={grado.id}
                    onClick={() => {
                      setSelectedGradoId(grado.id);
                      setCeldaSeleccionada(null);
                    }}
                    className={`h-8 px-2.5 rounded-md text-[11px] font-semibold transition-colors border flex items-center gap-2 ${activo
                        ? "bg-[#244563] text-white border-[#244563]"
                        : "bg-[#FFFFFF] text-[#4B5563] border-[#D8DEE6] hover:border-[#C96522]"
                      } focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40`}
                  >
                    <span>
                      {grado.nombre} - {grado.paralelo}
                    </span>
                    {esInicial && (
                      <span className="text-[10px] px-1.5 py-0.5 rounded-full bg-purple-100 text-[#9A4518] font-bold">
                        Inicial
                      </span>
                    )}
                    {horasGrado > 0 && (
                      <span
                        className={`text-[10px] px-1.5 py-0.5 rounded-full font-bold ${activo
                            ? "bg-[#FFFFFF] text-[#244563]"
                            : "bg-[#EAF0F6] text-[#1B354D]"
                          }`}
                      >
                        {horasGrado}h
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>
        )}

        {gradoEfectivoId && (
          <div className="grid grid-cols-1 gap-3 lg:grid-cols-[260px_minmax(0,1fr)] xl:grid-cols-[300px_minmax(0,1fr)]">
            {/* ============ COLUMNA IZQUIERDA: MATERIAS ============ */}
            <div className="space-y-3">
              {/* Mis materias en este grado */}
              <div className="rounded-lg border border-[#C8D6E5] bg-white p-3 shadow-[0_3px_12px_-8px_rgba(15,23,42,0.18)]">
                <div className="mb-2 flex items-center justify-between gap-2">
                  <h3 className="flex items-center gap-1.5 text-[11px] font-semibold text-[#273444]">
                    <FaCheckCircle className="text-[#244563]" />
                    Mis materias asignadas
                  </h3>
                  <span className="rounded-md border border-[#E4E8EE] bg-[#ECEFF3] px-2 py-0.5 text-[10px] font-bold text-[#64748B]">
                    {horasEnGrado}h/sem
                  </span>
                </div>
                <div className="space-y-2">
                  {misMaterias.map((asignacion) => {
                    const destreza = destrezas.find(
                      (d) => d.id === asignacion.destrezaId,
                    );
                    const horas = horasDe(asignacion);
                    return (
                      <div
                        key={asignacion.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-[#C8D6E5] bg-[#EAF0F6] p-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-[11px] font-semibold text-[#273444]">
                            {destreza?.nombre || "Materia"}
                          </p>
                          <p className="text-[10px] text-[#1B354D]">
                            {horas} h/sem
                            {horas === 0 && (
                              <span className="ml-1 text-[#C96522]">
                                · sin horas asignadas
                              </span>
                            )}
                          </p>
                        </div>
                        <button
                          onClick={() => removerMateria(asignacion)}
                          disabled={saving || !puedeEditar}
                          className="min-h-8 shrink-0 rounded p-2 text-[#C93F45] opacity-70 transition-colors hover:bg-red-100 hover:opacity-100 disabled:opacity-30 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40"
                          title="Quitar materia"
                        >
                          <FaTrash className="text-[10px]" />
                        </button>
                      </div>
                    );
                  })}
                  {misMaterias.length === 0 && (
                    <p className="py-4 text-center text-[11px] text-[#9CA3AF]">
                      Aún no tienes materias en este grado.
                    </p>
                  )}
                </div>
              </div>

              {/* Agregar materias */}
              <div className="rounded-lg border border-[#D8DEE6] bg-white p-3 shadow-[0_3px_12px_-8px_rgba(15,23,42,0.18)]">
                <h3 className="mb-1 flex items-center gap-1.5 text-[11px] font-semibold text-[#273444]">
                  <FaPlus className="text-[#244563] text-[10px]" />
                  Agregar materias
                </h3>
                <p className="mb-2 text-[10px] text-[#6B7280]">
                  {esInicialOPreparatoria
                    ? "Usa “Asignar todo” para agregar todas las destrezas de un ámbito, o agrégalas una por una."
                    : "Solo aparecen las materias que ningún docente tiene en este grado."}
                </p>
                <div className="max-h-96 space-y-2 overflow-y-auto pr-1">
                  {destrezasDisponibles.length === 0 ? (
                    <div className="py-6 text-center text-[#9CA3AF]">
                      <FaCheck className="mx-auto mb-2 text-lg text-[#244563]" />
                      <p className="text-[11px]">
                        No hay más materias disponibles en este grado.
                      </p>
                    </div>
                  ) : esInicialOPreparatoria ? (
                    destrezasPorAmbito.map(
                      ({ ambito, destrezas: destrezasAmbito }) => (
                        <div
                          key={ambito.id}
                          className="overflow-hidden rounded-md border border-[#D8DEE6]"
                        >
                          <div className="flex items-center justify-between gap-2 border-b border-[#D8DEE6] bg-[#ECEFF3] px-2.5 py-1.5">
                            <div className="min-w-0">
                              <h4 className="truncate text-[11px] font-semibold text-[#273444]">
                                {ambito.nombre}
                              </h4>
                              <p className="text-[10px] text-purple-700">
                                {destrezasAmbito.length} disponible
                                {destrezasAmbito.length !== 1 ? "s" : ""}
                              </p>
                            </div>
                            <button
                              onClick={() => asignarTodasDelAmbito(ambito.id)}
                              disabled={saving || !puedeEditar}
                              className={botonPrimario}
                              title={`Asignar todas las destrezas de ${ambito.nombre}`}
                            >
                              {saving ? (
                                <FaSpinner className="animate-spin text-[10px]" />
                              ) : (
                                <>
                                  <FaPlus className="text-[9px]" /> Asignar todo
                                </>
                              )}
                            </button>
                          </div>
                          <div className="space-y-1.5 p-2">
                            {destrezasAmbito.map((destreza) => (
                              <div
                                key={destreza.id}
                                className="flex items-center justify-between gap-2 rounded-md border border-[#D8DEE6] bg-[#ECEFF3] p-2"
                              >
                                <span className="min-w-0 truncate text-[11px] font-medium text-[#374151]">
                                  {destreza.nombre}
                                </span>
                                <button
                                  onClick={() => asignarMateria(destreza.id)}
                                  disabled={saving || !puedeEditar}
                                  className={botonPrimario}
                                >
                                  Agregar
                                </button>
                              </div>
                            ))}
                          </div>
                        </div>
                      ),
                    )
                  ) : (
                    destrezasDisponibles.map((destreza) => (
                      <div
                        key={destreza.id}
                        className="flex items-center justify-between gap-2 rounded-md border border-[#D8DEE6] bg-[#ECEFF3] p-2"
                      >
                        <div className="min-w-0">
                          <p className="truncate text-[11px] font-semibold text-[#374151]">
                            {destreza.nombre}
                          </p>
                          <p className="flex items-center gap-1 truncate text-[10px] text-[#64748B]">
                            <FaBook className="text-[9px] text-purple-600" />
                            {getAmbitoNombre(destreza.ambitoId)}
                          </p>
                        </div>
                        <button
                          onClick={() => asignarMateria(destreza.id)}
                          disabled={saving || !puedeEditar}
                          className={botonPrimario}
                        >
                          Agregar
                        </button>
                      </div>
                    ))
                  )}
                </div>
              </div>
            </div>

            {/* ============ COLUMNA DERECHA: HORARIO SEMANAL ============ */}
            <div className="min-w-0">
              <div className="overflow-hidden rounded-lg border border-[#C8D6E5] bg-white shadow-[0_3px_12px_-8px_rgba(15,23,42,0.18)]">
                <div className="border-b border-[#D8DEE6] bg-[#ECEFF3] px-3 py-2">
                  <h3 className="flex items-center gap-1.5 text-[11px] font-semibold text-[#273444]">
                    <FaBookOpen className="text-[#244563]" />
                    Mi horario semanal · {gradoActual?.nombre} -{" "}
                    {gradoActual?.paralelo}
                  </h3>
                  <p className="mt-0.5 text-[10px] text-[#64748B]">
                    Clic en una celda libre para asignar una de tus materias.
                    Clic en tu materia para quitarla. Las celdas con candado ya
                    están ocupadas.
                  </p>
                  <div className="mt-1.5 flex flex-wrap gap-3 text-[10px] font-semibold">
                    <span className="flex items-center gap-1 text-[#244563]">
                      <span className="h-3 w-3 rounded bg-[#244563]" /> Mi
                      materia
                    </span>
                    <span className="flex items-center gap-1 text-amber-700">
                      <span className="h-3 w-3 rounded border border-amber-300 bg-amber-100" />
                      Ocupado en otro grado
                    </span>
                    <span className="flex items-center gap-1 text-purple-700">
                      <span className="h-3 w-3 rounded border border-purple-300 bg-purple-100" />
                      Otro docente
                    </span>
                  </div>
                </div>

                {/* En PC la grilla cabe completa; en pantallas pequeñas
                    se permite deslizar horizontalmente. */}
                <div className="overflow-x-auto p-3">
                  <div className="grid min-w-130 grid-cols-[28px_repeat(5,minmax(0,1fr))] gap-1.5">
                    {/* Encabezado */}
                    <div />
                    {DIAS_SEMANA.map((d) => (
                      <div
                        key={d.id}
                        className="flex h-6 items-center justify-center rounded bg-[#ECEFF3] text-[10px] font-bold uppercase text-[#4B5563]"
                      >
                        {d.nombre}
                      </div>
                    ))}
                    {/* Filas */}
                    {FILAS_HORARIO.map((fila, i) =>
                      fila.tipo === "recreo" ? (
                        <div
                          key={`rec-${i}`}
                          className="col-span-6 flex h-5 items-center justify-center rounded border border-amber-100 bg-amber-50 text-[9px] font-bold tracking-widest text-amber-700"
                          title="Recreo (no asignable)"
                        >
                          RECREO
                        </div>
                      ) : (
                        <div key={`h-${fila.hora}`} className="contents">
                          <div className="flex h-14 items-center justify-center text-[10px] font-bold text-[#6B7280]">
                            {fila.hora}ª
                          </div>
                          {DIAS_SEMANA.map((d) => (
                            <div key={d.id}>{renderCelda(d, fila.hora)}</div>
                          ))}
                        </div>
                      ),
                    )}
                  </div>
                </div>
              </div>
            </div>
          </div>
        )}

        {gradosFiltrados.length === 0 && ready && (
          <div className="bg-yellow-50 border border-yellow-200 rounded-lg p-4 text-center">
            <FaExclamationTriangle className="text-yellow-600 text-2xl mx-auto mb-3" />
            <p className="text-yellow-800 font-medium mb-2">
              No tienes grados asignados
            </p>
            <p className="text-[11px] text-yellow-700">
              Contacta al administrador para que te asigne grados antes de
              configurar tu horario.
            </p>
          </div>
        )}
      </div>

      {renderModalCelda()}

      {/* ============ TOASTS ============ */}
      <div className="fixed top-4 right-4 z-110 space-y-2 pointer-events-none max-w-sm w-full">
        {toasts.map((toast) => {
          const config = toastConfig[toast.type];
          const Icon = config.icon;
          return (
            <div
              key={toast.id}
              className={`pointer-events-auto bg-[#FFFFFF] border-l-4 ${config.bg} rounded-lg shadow-[0_20px_50px_-28px_rgba(15,23,42,0.40)] p-3 flex items-start gap-3 animate-in slide-in-from-right duration-300 border border-[#D8DEE6]`}
            >
              <div
                className={`${config.iconBg} w-8 h-8 rounded-full flex items-center justify-center shrink-0`}
              >
                <Icon className="text-white text-[11px]" />
              </div>
              <div className="flex-1 min-w-0">
                <p className={`font-semibold text-[11px] ${config.titleColor}`}>
                  {toast.title}
                </p>
                {toast.message && (
                  <p
                    className={`text-[10px] ${config.msgColor} mt-0.5 whitespace-pre-line`}
                  >
                    {toast.message}
                  </p>
                )}
              </div>
              <button
                onClick={() => cerrarToast(toast.id)}
                className="min-h-8 text-gray-400 hover:text-gray-600 shrink-0 transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40"
              >
                <FaTimes className="w-4 h-4" />
              </button>
            </div>
          );
        })}
      </div>

      {/* ============ MODAL DE CONFIRMACIÓN ============ */}
      {confirmModal.isOpen && (
        <div className="fixed inset-0 bg-[#111827]/40 backdrop-blur-[2px] flex items-center justify-center z-110 p-3 animate-in fade-in duration-200">
          <div className="bg-[#FFFFFF] rounded-lg shadow-[0_20px_50px_-28px_rgba(15,23,42,0.40)] max-w-md w-full overflow-hidden animate-in zoom-in-95 duration-200 border border-[#D8DEE6]">
            <div className="bg-[#ECEFF3] px-4 pt-6 pb-4 border-b border-[#D8DEE6]">
              <div className="flex items-start gap-3">
                <div className="w-12 h-12 rounded-full bg-[#D8DEE6] flex items-center justify-center shrink-0">
                  <ConfirmIcon className="text-[#4B5563] text-sm" />
                </div>
                <div className="flex-1 min-w-0">
                  <h3 className="text-sm font-semibold text-[#273444] mb-1">
                    {confirmModal.title}
                  </h3>
                  <p className="text-[11px] text-[#64748B] leading-relaxed whitespace-pre-line">
                    {confirmModal.message}
                  </p>
                </div>
              </div>
            </div>
            <div className="px-4 py-4 bg-[#ECEFF3] flex gap-3 justify-end">
              <button
                onClick={confirmModal.onCancel}
                className="min-h-8 px-4 bg-[#FFFFFF] hover:bg-[#ECEFF3] text-[#4B5563] border border-[#BFC9D4] rounded-md text-[11px] font-semibold transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40"
              >
                {confirmModal.cancelText || "Cancelar"}
              </button>
              <button
                onClick={confirmModal.onConfirm}
                className={`min-h-8 px-4 ${confirmModal.confirmColor || "bg-[#C93F45] hover:bg-[#AD3038]"} text-white rounded-md text-[11px] font-semibold transition-colors flex items-center gap-2 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[#244563]/40`}
              >
                <ConfirmIcon className="text-[10px]" />
                {confirmModal.confirmText || "Confirmar"}
              </button>
            </div>
          </div>
        </div>
      )}
    </Layout>
  );
}