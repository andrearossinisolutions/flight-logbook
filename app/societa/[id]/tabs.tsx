"use client";

import React, { useState, useEffect } from "react";
import { createPortal } from "react-dom";
import { useRouter } from "next/navigation";
import { addAircraft, addFixedCost, addMember, getMonthlyReport, deleteAircraft, deleteFixedCost, removeMember, updateAircraft, updateFixedCost, addTransaction, deleteTransaction, updatePartnershipSettings, deletePartnership, cancelInvitation, addMessage, deleteMessage, addAircraftReminder, updateAircraftReminder, deleteAircraftReminder, logAircraftMaintenance, deleteMaintenanceLog, addRecommendedReminders, addBooking, deleteBooking, updateBooking, settleDirectPayment, uploadAircraftDocument, deleteAircraftDocument } from "./actions";
import { NavDropdown } from "@/components/nav-dropdown";
import { SubmitButton } from "@/components/submit-button";
import { AircraftFuelFields } from "@/components/aircraft-fuel-fields";
import { DeleteMovementButton } from "@/components/delete-movement-button";
import { deleteRefuel } from "@/app/refuel-actions";
import { formatLiters, splitRangeReserve, RESERVE_MINUTES } from "@/lib/fuel";
import Link from "next/link";
import { ProgressBar } from "@/components/progress-bar";
import { formatDateDisplay, formatTimeDisplay, daysFromDate, formatDateTimeInput, getRomeDateTimeParts, formatDateInput, formatHoursToHHMM } from "@/lib/utils";
import {
  DashboardIcon,
  FileTextIcon,
  WalletIcon,
  SettingsIcon,
  CalendarIcon,
  AirplaneIcon,
  PencilIcon,
  ExpandIcon,
  CollapseIcon
} from "@/components/icons";

function formatMinutes(minutes: number) {
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return `${h}:${m < 10 ? '0' : ''}${m}`;
}

function formatBytes(bytes: number, decimals = 1) {
  if (!bytes) return "0 Bytes";
  const k = 1024;
  const dm = decimals < 0 ? 0 : decimals;
  const sizes = ["Bytes", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(k));
  return `${parseFloat((bytes / Math.pow(k, i)).toFixed(dm))} ${sizes[i]}`;
}


function formatMonth(monthNum: number | null | undefined): string {
  if (!monthNum) return "";
  const months = [
    "gennaio", "febbraio", "marzo", "aprile", "maggio", "giugno",
    "luglio", "agosto", "settembre", "ottobre", "novembre", "dicembre"
  ];
  return months[monthNum - 1] || "";
}

function handleCheckboxChange(
  e: React.ChangeEvent<HTMLInputElement>,
  reminders: any[]
) {
  const checkbox = e.target;
  const isChecked = checkbox.checked;
  const changedId = checkbox.value;

  const form = checkbox.form;
  if (!form) return;

  const inputs = Array.from(form.querySelectorAll<HTMLInputElement>('input[name="covers"]'));

  // Build mapping of reminder relations
  const reminderMap = new Map<string, { covers: string[]; coveredBy: string[] }>();
  for (const r of reminders) {
    reminderMap.set(r.id, {
      covers: r.covers?.map((c: any) => c.id) || [],
      coveredBy: r.coveredBy?.map((c: any) => c.id) || [],
    });
  }

  const visited = new Set<string>();

  if (isChecked) {
    // Cascade check: check everything that this reminder covers (recursively)
    const checkQueue = [...(reminderMap.get(changedId)?.covers || [])];
    while (checkQueue.length > 0) {
      const currentId = checkQueue.shift()!;
      if (!visited.has(currentId)) {
        visited.add(currentId);
        
        const input = inputs.find(i => i.value === currentId);
        if (input) {
          input.checked = true;
        }

        const subCovers = reminderMap.get(currentId)?.covers || [];
        checkQueue.push(...subCovers);
      }
    }
  } else {
    // Cascade uncheck: uncheck everything that covers this reminder (recursively)
    const uncheckQueue = [...(reminderMap.get(changedId)?.coveredBy || [])];
    while (uncheckQueue.length > 0) {
      const currentId = uncheckQueue.shift()!;
      if (!visited.has(currentId)) {
        visited.add(currentId);

        const input = inputs.find(i => i.value === currentId);
        if (input) {
          input.checked = false;
        }

        const subCoveredBy = reminderMap.get(currentId)?.coveredBy || [];
        uncheckQueue.push(...subCoveredBy);
      }
    }
  }
}

function getMaintenanceSplit(log: any, aircraft: any, partnershipFlights: any[], members: any[]) {
  const logHours = Number(log.performedAtHours);
  const cost = Number(log.cost || 0);
  if (cost <= 0) return null;

  // 1. Find the previous maintenance hours for this aircraft
  const otherLogs = aircraft.maintenanceLogs || [];
  const prevLogs = otherLogs.filter((l: any) => Number(l.performedAtHours) < logHours);
  let prevHours = Number(aircraft.initialHours);
  if (prevLogs.length > 0) {
    const maxPrev = Math.max(...prevLogs.map((l: any) => Number(l.performedAtHours)));
    prevHours = maxPrev;
  }

  // 2. Sort all flights for this aircraft in chronological order (ascending by date)
  const aircraftFlights = partnershipFlights
    .filter((f: any) => f.partnershipAircraftId === aircraft.id)
    .map((f: any) => ({
      ...f,
      dateVal: new Date(f.movement.date).getTime()
    }))
    .sort((a: any, b: any) => a.dateVal - b.dateVal);

  // 3. Assign start/end engine hours to each flight
  let currentHours = Number(aircraft.initialHours);
  const flightsWithHours = aircraftFlights.map((f: any) => {
    const durationHours = f.durationMinutes / 60;
    const startHours = currentHours;
    const endHours = currentHours + durationHours;
    currentHours = endHours;
    return {
      ...f,
      startHours,
      endHours
    };
  });

  // 4. Filter flights in the interval (prevHours, logHours]
  // We use a small buffer margin of 0.05 hours (3 mins) to handle floating point issues.
  const intervalFlights = flightsWithHours.filter((f: any) => {
    return f.endHours > prevHours && f.endHours <= logHours + 0.05;
  });

  // 5. Aggregate duration by user
  const userDurations: { [userId: string]: number } = {};
  for (const m of members) {
    userDurations[m.userId] = 0;
  }

  let totalDurationMinutes = 0;
  for (const f of intervalFlights) {
    const uid = f.movement.userId || f.movement.user?.id;
    if (userDurations[uid] === undefined) {
      userDurations[uid] = 0;
    }
    // I voli officina non concorrono al riparto (restano nelle ore motore)
    if (f.isWorkshop) continue;
    userDurations[uid] += f.durationMinutes;
    totalDurationMinutes += f.durationMinutes;
  }

  // 6. Calculate shares
  const shares = members.map((m: any) => {
    const minutes = userDurations[m.userId] || 0;
    const shareAmount = totalDurationMinutes > 0 
      ? cost * (minutes / totalDurationMinutes) 
      : cost / members.length;
    return {
      userId: m.userId,
      name: m.user.fullName || m.user.email,
      minutes,
      hours: minutes / 60,
      amount: shareAmount
    };
  });

  return {
    prevHours,
    logHours,
    totalDurationMinutes,
    shares
  };
}

// Autonomia come "HH:MM + 30' riserva": il valore è l'autonomia meno la riserva.
function RangeWithReserve({ hours }: { hours: number }) {
  const { usableHours, belowReserve } = splitRangeReserve(hours);
  return (
    <>
      <strong>{formatHoursToHHMM(usableHours)}</strong>
      <span className="muted">{belowReserve ? `, sotto la riserva di ${RESERVE_MINUTES}'` : ` + ${RESERVE_MINUTES}' riserva`}</span>
    </>
  );
}

// Soglie di colore della barra "A bordo" in base all'autonomia (ore).
const FUEL_RANGE_RED_HOURS = 1;
const FUEL_RANGE_AMBER_HOURS = 2;
// Soglie di colore della barra "In hangar" in base ai litri assoluti (sotto la soglia).
const HANGAR_RED_LITERS = 20;
const HANGAR_AMBER_LITERS = 40;

export function PartnershipTabs({ partnership, isAdmin, currentUserId, lastFlights = [], partnershipFlights = [], fuelStatus = [], fuelLogs = [], editBookingId, tab, prefillAircraftId, prefillStartTime, prefillEndTime, prefillNotes }: any) {
  const [activeTab, setActiveTab] = useState(() => {
    if (tab === "bookings" || editBookingId || prefillAircraftId || prefillStartTime || prefillEndTime) {
      return "BOOKINGS";
    }
    return "BACHECA";
  });
  const router = useRouter();

  // Il tab bar viene mostrato nell'header della pagina (accanto al titolo), se presente
  const [tabSlot, setTabSlot] = useState<HTMLElement | null>(null);
  useEffect(() => {
    setTabSlot(document.getElementById("partnership-tabs-slot"));
  }, []);

  // State for transaction type when adding a new transaction with cassa disabled
  const [newTxType, setNewTxType] = useState("MEMBER_EXPENSE");

  // Precompute computed start/end engine hours for all flights grouped by aircraft
  const flightHoursMap = React.useMemo(() => {
    const map = new Map<string, { startHours: number; endHours: number }>();
    if (!partnership.aircrafts) return map;

    for (const a of partnership.aircrafts) {
      // Get all flights for this aircraft in chronological order
      const aircraftFlights = partnershipFlights
        .filter((f: any) => f.partnershipAircraftId === a.id)
        .map((f: any) => ({
          ...f,
          dateVal: new Date(f.movement.date).getTime()
        }))
        .sort((x: any, y: any) => x.dateVal - y.dateVal);

      let currentHours = Number(a.initialHours);
      for (const f of aircraftFlights) {
        const durationHours = f.durationMinutes / 60;
        const startHours = currentHours;
        const endHours = currentHours + durationHours;
        currentHours = endHours;
        
        map.set(f.id, { startHours, endHours });
      }
    }
    return map;
  }, [partnership.aircrafts, partnershipFlights]);

  const getFlightOrametro = React.useCallback((flight: any) => {
    if (flight.hobbsStartMinutes != null && flight.hobbsEndMinutes != null) {
      return {
        start: flight.hobbsStartMinutes / 60,
        end: flight.hobbsEndMinutes / 60
      };
    }
    return {
      start: null,
      end: null
    };
  }, []);

  // Find mismatches per aircraft
  const mismatches = React.useMemo(() => {
    const startMismatches = new Set<string>(); // flight IDs where the start is mismatched with previous flight's end
    const endMismatches = new Set<string>();   // flight IDs where the end is mismatched with next flight's start

    if (!partnership.aircrafts) return { startMismatches, endMismatches };

    for (const a of partnership.aircrafts) {
      const aircraftFlights = partnershipFlights
        .filter((f: any) => f.partnershipAircraftId === a.id)
        .map((f: any) => ({
          ...f,
          dateVal: new Date(f.movement.date).getTime()
        }))
        .sort((x: any, y: any) => x.dateVal - y.dateVal);

      for (let i = 0; i < aircraftFlights.length - 1; i++) {
        const currentFlight = aircraftFlights[i];
        const nextFlight = aircraftFlights[i + 1];

        const currentOram = getFlightOrametro(currentFlight);
        const nextOram = getFlightOrametro(nextFlight);

        if (currentOram && nextOram) {
          if (currentOram.end !== null && nextOram.start !== null) {
            const currentEndStr = formatHoursToHHMM(currentOram.end);
            const nextStartStr = formatHoursToHHMM(nextOram.start);

            if (currentEndStr !== nextStartStr) {
              endMismatches.add(currentFlight.id);
              startMismatches.add(nextFlight.id);
            }
          }
        }
      }
    }

    return { startMismatches, endMismatches };
  }, [partnership.aircrafts, partnershipFlights, getFlightOrametro]);

  // Stato espansione widget Bacheca Messaggi
  const [isMessagesExpanded, setIsMessagesExpanded] = useState(false);

  // Stato filtri per la scheda Logbook
  const [logbookAircraft, setLogbookAircraft] = useState("");
  const [logbookPilot, setLogbookPilot] = useState("");
  const [logbookSearch, setLogbookSearch] = useState("");

  // Calcolo scadenze manutenzione per Bacheca
  const alerts: any[] = [];
  if (partnership.aircrafts) {
    for (const a of partnership.aircrafts) {
      const totalHours = a.totalHours;
      for (const r of (a.reminders || [])) {
        let isOverdue = false;
        let isWarning = false;
        
        let hoursRemainingNum = Infinity;
        let daysRemainingNum = Infinity;
        
        const detailsParts: string[] = [];
        
        if (r.hoursInterval !== null && r.hoursInterval !== undefined) {
          const hoursInt = Number(r.hoursInterval);
          const nextDeadlineHours = Number(r.lastCompletedHours) + hoursInt;
          const remainingHours = nextDeadlineHours - totalHours;
          hoursRemainingNum = remainingHours;
          
          if (remainingHours <= 10) {
            isWarning = true;
          }
          if (remainingHours <= 0) {
            isOverdue = true;
          }
          
          detailsParts.push(`Scadenza a ${formatHoursToHHMM(nextDeadlineHours)} (ogni ${hoursInt}h)`);
        }
        
        if (r.monthsInterval !== null && r.monthsInterval !== undefined && r.lastCompletedDate) {
          const monthsInt = Number(r.monthsInterval);
          const nextDeadlineDate = new Date(r.lastCompletedDate);
          nextDeadlineDate.setMonth(nextDeadlineDate.getMonth() + monthsInt);
          
          const today = new Date();
          const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
          const deadlineStart = new Date(nextDeadlineDate.getFullYear(), nextDeadlineDate.getMonth(), nextDeadlineDate.getDate());
          
          const remainingDays = Math.ceil((deadlineStart.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
          daysRemainingNum = remainingDays;
          
          if (remainingDays <= 30) {
            isWarning = true;
          }
          if (remainingDays <= 0) {
            isOverdue = true;
          }
          
          const formattedDate = nextDeadlineDate.toLocaleDateString("it-IT", {
            day: "2-digit",
            month: "2-digit",
            year: "numeric"
          });
          detailsParts.push(`Scadenza il ${formattedDate} (ogni ${monthsInt} mesi)`);
        }
        
        if (isWarning || isOverdue) {
          let labelText = "";
          const hasHours = r.hoursInterval !== null && r.hoursInterval !== undefined;
          const hasMonths = r.monthsInterval !== null && r.monthsInterval !== undefined && r.lastCompletedDate;
          
          const isHoursMoreUrgent = hasHours && (!hasMonths || (hoursRemainingNum / 10 <= daysRemainingNum / 30));
          
          if (isHoursMoreUrgent) {
            if (hoursRemainingNum <= 0) {
              labelText = `SCADUTO da ${formatHoursToHHMM(Math.abs(hoursRemainingNum))}!`;
            } else {
              labelText = `In scadenza! Mancano solo ${formatHoursToHHMM(hoursRemainingNum)}.`;
            }
          } else if (hasMonths) {
            if (daysRemainingNum <= 0) {
              const absDays = Math.abs(daysRemainingNum);
              labelText = `SCADUTO da ${absDays} giorn${absDays === 1 ? 'o' : 'i'}!`;
            } else {
              labelText = `In scadenza! Mancano solo ${daysRemainingNum} giorn${daysRemainingNum === 1 ? 'o' : 'i'}.`;
            }
          }
          
          alerts.push({
            aircraftRegistration: a.registration,
            reminderDescription: r.description,
            isOverdue,
            labelText,
            detailsText: `${r.description} · ${detailsParts.join(" o ")}`
          });
        }
      }
    }
  }

  // Calcolo percentuale ore volate per ogni scadenza manutenzione a ore (Bacheca)
  const maintenanceHoursProgress: any[] = [];
  if (partnership.aircrafts) {
    for (const a of partnership.aircrafts) {
      const totalHours = a.totalHours;
      for (const r of (a.reminders || [])) {
        if (r.hoursInterval === null || r.hoursInterval === undefined) continue;

        const hoursInt = Number(r.hoursInterval);
        const lastCompletedHours = Number(r.lastCompletedHours);
        const hoursUsed = totalHours - lastCompletedHours;
        const hoursRemaining = hoursInt - hoursUsed;
        const percent = Math.min(100, Math.max(0, (hoursUsed / hoursInt) * 100));

        maintenanceHoursProgress.push({
          key: r.id,
          aircraftRegistration: a.registration,
          reminderDescription: r.description,
          hoursIntervalLabel: `${hoursInt}h`,
          hoursUsed,
          hoursRemaining,
          percent,
          isOverdue: hoursRemaining <= 0
        });
      }
    }
  }

  // Edit state
  const [editingAircraftId, setEditingAircraftId] = useState<string | null>(null);
  const [loggingReminderId, setLoggingReminderId] = useState<string | null>(null);
  const [editingFixedCostId, setEditingFixedCostId] = useState<string | null>(null);
  const [editingReminderId, setEditingReminderId] = useState<string | null>(null);
  const [editingFixedCostPeriod, setEditingFixedCostPeriod] = useState("MONTHLY");
  const [editingFixedCostYear, setEditingFixedCostYear] = useState<string>(new Date().getFullYear().toString());
  const [newFixedCostPeriod, setNewFixedCostPeriod] = useState("MONTHLY");
  const [newFixedCostYear, setNewFixedCostYear] = useState<string>(new Date().getFullYear().toString());
  const [roundingTarget, setRoundingTarget] = useState("");

  // Report state
  const [reportMonth, setReportMonth] = useState(new Date().getMonth());
  const [reportYear, setReportYear] = useState(new Date().getFullYear());
  const [reportData, setReportData] = useState<any>(null);
  const [isLoadingReport, setIsLoadingReport] = useState(false);

  // Booking agenda state
  const [visibleBookingsCount, setVisibleBookingsCount] = useState(10);
  const [selectedFormDate, setSelectedFormDate] = useState<string>(() => {
    const pad = (n: number) => String(n).padStart(2, '0');
    const today = new Date();
    return `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`;
  });
  const [bookingError, setBookingError] = useState<string | null>(null);
  const [bookingSuccess, setBookingSuccess] = useState<string | null>(null);
  const [isSubmittingBooking, setIsSubmittingBooking] = useState(false);
  const [isDeletingBookingId, setIsDeletingBookingId] = useState<string | null>(null);
  const [editingBooking, setEditingBooking] = useState<any | null>(null);

  useEffect(() => {
    if (editBookingId && partnership.bookings) {
      const b = partnership.bookings.find((x: any) => x.id === editBookingId);
      if (b) {
        setEditingBooking({
          id: b.id,
          aircraftId: b.aircraftId,
          startTime: formatDateTimeInput(b.startTime),
          endTime: formatDateTimeInput(b.endTime),
          notes: b.notes || "",
          userId: b.userId
        });
        
        // Scroll to the booking form after a small timeout to let the page render
        setTimeout(() => {
          const formCol = document.querySelector(".bookings-form-col");
          if (formCol) {
            formCol.scrollIntoView({ behavior: "smooth" });
          }
        }, 100);
      }
    } else if (prefillAircraftId || prefillStartTime || prefillEndTime) {
      // Scroll to the booking form after a small timeout to let the page render
      setTimeout(() => {
        const formCol = document.querySelector(".bookings-form-col");
        if (formCol) {
          formCol.scrollIntoView({ behavior: "smooth" });
        }
      }, 100);
    }
  }, [editBookingId, partnership.bookings, prefillAircraftId, prefillStartTime, prefillEndTime]);

  const now = new Date();
  const upcomingBookings = (partnership.bookings || [])
    .filter((b: any) => new Date(b.endTime) >= now)
    .sort((a: any, b: any) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime())
    .slice(0, 3);

  async function handleAddBooking(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setBookingError(null);
    setBookingSuccess(null);
    setIsSubmittingBooking(true);
    const form = e.currentTarget;
    const fd = new FormData(form);
    try {
      await addBooking(partnership.id, fd);
      setBookingSuccess("Prenotazione inserita con successo!");
      form.reset();
    } catch (err: any) {
      setBookingError(err.message || "Errore durante l'inserimento della prenotazione.");
    } finally {
      setIsSubmittingBooking(false);
    }
  }

  async function handleUpdateBooking(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (!editingBooking) return;
    setBookingError(null);
    setBookingSuccess(null);
    setIsSubmittingBooking(true);
    const form = e.currentTarget;
    const fd = new FormData(form);
    try {
      await updateBooking(partnership.id, editingBooking.id, fd);
      setBookingSuccess("Prenotazione modificata con successo!");
      setEditingBooking(null);
      form.reset();
    } catch (err: any) {
      setBookingError(err.message || "Errore durante la modifica della prenotazione.");
    } finally {
      setIsSubmittingBooking(false);
    }
  }

  async function handleDeleteBooking(bookingId: string) {
    if (!window.confirm("Sei sicuro di voler eliminare questa prenotazione?")) return;
    setBookingError(null);
    setBookingSuccess(null);
    setIsDeletingBookingId(bookingId);
    try {
      await deleteBooking(partnership.id, bookingId);
      setBookingSuccess("Prenotazione eliminata con successo.");
    } catch (err: any) {
      setBookingError(err.message || "Errore durante l'eliminazione della prenotazione.");
    } finally {
      setIsDeletingBookingId(null);
    }
  }

  // Booking agenda helpers
  const formatTime = (dateStr: string) => {
    const parts = getRomeDateTimeParts(new Date(dateStr));
    return `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
  };

  const formatDateShort = (dateStr: string) => {
    const parts = getRomeDateTimeParts(new Date(dateStr));
    const months = ["Gen", "Feb", "Mar", "Apr", "Mag", "Giu", "Lug", "Ago", "Set", "Ott", "Nov", "Dic"];
    return `${String(parts.day).padStart(2, '0')} ${months[parts.month - 1]}`;
  };

  // La dipendenza è una firma del contenuto e non l'array: dopo ogni server action
  // il refresh del router rigenera `transactions` con una nuova identità e l'effetto
  // ricaricherebbe il report all'infinito.
  const txSignature = partnership.transactions
    .map((t: any) => `${t.id}:${t.amount}:${t.type}:${t.date}:${t.userId ?? ""}:${t.recipientId ?? ""}:${t.description ?? ""}:${t.maintenanceLogId ?? ""}`)
    .join("|");

  useEffect(() => {
    if (activeTab === "REPORT" || (activeTab === "CASSA" && partnership.disableSharedFund)) {
      loadReport();
    }
  }, [activeTab, reportMonth, reportYear, txSignature]);

  async function loadReport() {
    setIsLoadingReport(true);
    try {
      const data = await getMonthlyReport(partnership.id, reportYear, reportMonth);
      setReportData(data);
    } catch (error) {
      console.error(error);
    } finally {
      setIsLoadingReport(false);
    }
  }

  function renderSettlement() {
    if (!reportData || !reportData.reports || reportData.reports.length < 2) return null;
                const reports = reportData.reports;
                const balances = reports.map((r: any) => ({
                  userId: r.userId,
                  name: r.fullName,
                  amount: r.totalBalance || 0,
                }));

                const debtors = balances.filter((b: any) => b.amount > 0.01).map((b: any) => ({ ...b }));
                const creditors = balances.filter((b: any) => b.amount < -0.01).map((b: any) => ({ ...b }));

                const payments: { from: string; fromId: string; to: string; toId: string; amount: number }[] = [];
                let debtorIdx = 0;
                let creditorIdx = 0;

                debtors.sort((a: any, b: any) => b.amount - a.amount);
                creditors.sort((a: any, b: any) => a.amount - b.amount);

                while (debtorIdx < debtors.length && creditorIdx < creditors.length) {
                  const d = debtors[debtorIdx];
                  const c = creditors[creditorIdx];
                  const amountToPay = Math.min(d.amount, -c.amount);

                  if (amountToPay > 0.01) {
                    payments.push({
                      from: d.name,
                      fromId: d.userId,
                      to: c.name,
                      toId: c.userId,
                      amount: amountToPay,
                    });
                  }

                  d.amount -= amountToPay;
                  c.amount += amountToPay;

                  if (d.amount <= 0.01) debtorIdx++;
                  if (c.amount >= -0.01) creditorIdx++;
                }

                return (
                  <div style={{ padding: 20, background: "rgba(37, 99, 235, 0.04)", border: "1px solid rgba(37, 99, 235, 0.15)", borderRadius: 12 }}>
                    <h3 style={{ marginTop: 0, color: "var(--primary-strong)", display: "flex", alignItems: "center", gap: 8 }}>
                      <span>🤝</span> Regolamento dei Conti
                    </h3>
                    <p className="muted" style={{ fontSize: "0.9rem", marginTop: 4, marginBottom: 16 }}>
                      Per pareggiare spese e voli fino ad oggi, i soci devono effettuare i seguenti trasferimenti diretti:
                    </p>

                    {payments.length === 0 ? (
                      <div style={{ padding: "12px 16px", background: "white", border: "1px solid var(--border)", borderRadius: 8, color: "var(--success)", fontWeight: 500 }}>
                        ✅ I conti sono perfettamente in pareggio. Non è necessario alcun trasferimento!
                      </div>
                    ) : (
                      <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                        {payments.map((p, idx) => (
                          <div key={idx} style={{ 
                            display: "flex", 
                            alignItems: "center", 
                            justifyContent: "space-between", 
                            background: "white", 
                            padding: "12px 16px", 
                            border: "1px solid var(--border)", 
                            borderRadius: 8,
                            boxShadow: "0 1px 2px rgba(0,0,0,0.02)"
                          }}>
                            <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
                              <span style={{ fontWeight: 600, color: "var(--danger)" }}>{p.from}</span>
                              <span className="muted" style={{ fontSize: "0.9rem" }}>deve dare</span>
                              <span style={{ fontSize: "1.1rem", fontWeight: 700, color: "var(--primary)" }}>€ {p.amount.toFixed(2)}</span>
                              <span className="muted" style={{ fontSize: "0.9rem" }}>a</span>
                              <span style={{ fontWeight: 600, color: "var(--success)" }}>{p.to}</span>
                            </div>
                            <button
                              className="btn secondary"
                              style={{ padding: "6px 12px", fontSize: "0.8rem", borderRadius: 8, display: "flex", alignItems: "center", gap: 6 }}
                              onClick={async (e) => {
                                if (!confirm(`Sei sicuro di voler registrare il pagamento di € ${p.amount.toFixed(2)} da ${p.from} a ${p.to} per regolare i conti?`)) {
                                  return;
                                }
                                const btn = e.currentTarget;
                                btn.disabled = true;
                                const origText = btn.innerHTML;
                                btn.innerText = "Registrazione...";
                                try {
                                  const now = new Date();
                                  const desc = `Saldato regolamento conti - ${formatMonth(now.getMonth() + 1)} ${now.getFullYear()}`;
                                  await settleDirectPayment(partnership.id, p.fromId, p.toId, p.amount, desc, new Date().getFullYear(), new Date().getMonth());
                                  await loadReport();
                                  router.refresh();
                                } catch (err: any) {
                                  alert("Errore durante la registrazione: " + err.message);
                                  btn.disabled = false;
                                  btn.innerHTML = origText;
                                }
                              }}
                            >
                              <span>💸</span> Registra pagamento
                            </button>
                          </div>
                        ))}
                      </div>
                    )}
                  </div>
                );
  }
  const tabItems = [
    { key: "BACHECA", label: "Bacheca", icon: DashboardIcon },
    { key: "BOOKINGS", label: "Prenotazioni", icon: CalendarIcon },
    { key: "LOGBOOK", label: "Logbook", icon: AirplaneIcon },
    ...(!partnership.disableSharedFund ? [{ key: "REPORT", label: "Rendiconto Mensile", icon: FileTextIcon }] : []),
    { key: "CASSA", label: partnership.disableSharedFund ? "Spese Soci" : "Cassa", icon: WalletIcon },
    { key: "SETTINGS", label: "Impostazioni", icon: SettingsIcon },
  ];

  const tabBar = (
    <>
      <div className="navbar-tabs partnership-tabs">
        {tabItems.map((item) => {
          const Icon = item.icon;
          return (
            <button
              key={item.key}
              type="button"
              className={`navbar-tab ${activeTab === item.key ? "active" : ""}`}
              style={{ border: "none", cursor: "pointer", background: activeTab === item.key ? "white" : "transparent" }}
              onClick={() => setActiveTab(item.key)}
              title={item.label}
            >
              <Icon size={18} />
              <span className="navbar-tab-text">{item.label}</span>
            </button>
          );
        })}
      </div>
      <NavDropdown
        ariaLabel="Sezioni della società"
        align="end"
        items={tabItems.map((item) => ({
          key: item.key,
          label: item.label,
          icon: item.icon,
          active: activeTab === item.key,
          onSelect: () => setActiveTab(item.key),
        }))}
      />
    </>
  );

  return (
    <div>
      {tabSlot ? createPortal(tabBar, tabSlot) : (
        <div style={{ display: "flex", justifyContent: "center", marginBottom: 24 }}>{tabBar}</div>
      )}

      {activeTab === "BACHECA" && (
        <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          {alerts.length > 0 && (
            <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
              {alerts.map((alert, i) => {
                const isOverdue = alert.isOverdue;
                const bg = isOverdue ? "rgba(180, 35, 24, 0.08)" : "#fffbeb";
                const border = isOverdue ? "1px solid rgba(220, 38, 38, 0.2)" : "1px solid rgba(217, 119, 6, 0.2)";
                const color = isOverdue ? "var(--danger)" : "#b45309";
                const icon = isOverdue ? "🚨" : "⚠️";

                return (
                  <div 
                    key={i} 
                    style={{ 
                      backgroundColor: bg, 
                      border, 
                      borderRadius: 16, 
                      padding: "16px 20px", 
                      color,
                      display: "flex",
                      alignItems: "center",
                      justifyContent: "space-between",
                      gap: 16
                    }}
                  >
                    <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                      <span style={{ fontSize: "1.5rem" }}>{icon}</span>
                      <div>
                        <div style={{ fontWeight: 700, fontSize: "0.95rem" }}>
                          Manutenzione {alert.aircraftRegistration}
                        </div>
                        <div style={{ fontSize: "0.85rem", marginTop: 2, opacity: 0.9 }}>
                          {alert.labelText} · {alert.detailsText}
                        </div>
                      </div>
                    </div>
                    <button 
                      onClick={() => setActiveTab("SETTINGS")}
                      className="btn"
                      style={{ 
                        backgroundColor: isOverdue ? "var(--danger)" : "#b45309", 
                        color: "white", 
                        padding: "8px 16px", 
                        fontSize: "0.85rem", 
                        border: "none",
                        borderRadius: 12,
                        fontWeight: 600,
                        whiteSpace: "nowrap",
                        cursor: "pointer"
                      }}
                    >
                      Gestisci
                    </button>
                  </div>
                );
              })}
            </div>
          )}

          <div className="bacheca-layout">
          {/* Colonna Sinistra: Ultimi Utilizzi / Prenotazioni */}
          <div className="bacheca-sidebar" style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            {/* Widget Prossime Prenotazioni */}
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.25rem", display: "flex", alignItems: "center", gap: 8 }}>
                  📅 Prossime prenotazioni
                </h2>
                <p className="muted" style={{ margin: 0, fontSize: "0.9rem" }}>
                  Le prenotazioni future degli aerei societari.
                </p>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                {upcomingBookings.length === 0 ? (
                  <div className="muted" style={{ 
                    padding: 20, 
                    border: "1px dashed var(--border)", 
                    borderRadius: 16,
                    textAlign: "center",
                    fontSize: "0.95rem"
                  }}>
                    Nessuna prenotazione futura.
                  </div>
                ) : (
                  upcomingBookings.map((b: any) => {
                    const isOwnBooking = b.userId === currentUserId;
                    const start = new Date(b.startTime);
                    const end = new Date(b.endTime);
                    
                    const formattedDate = start.toLocaleDateString("it-IT", {
                      timeZone: "Europe/Rome",
                      day: "2-digit",
                      month: "short"
                    });
                    const startParts = getRomeDateTimeParts(start);
                    const endParts = getRomeDateTimeParts(end);
                    const formattedStartTime = `${String(startParts.hour).padStart(2, '0')}:${String(startParts.minute).padStart(2, '0')}`;
                    const formattedEndTime = `${String(endParts.hour).padStart(2, '0')}:${String(endParts.minute).padStart(2, '0')}`;
                    const isSameDay = startParts.day === endParts.day &&
                                      startParts.month === endParts.month &&
                                      startParts.year === endParts.year;
                    
                    return (
                      <div key={b.id} style={{
                        background: "var(--bg, #f6f8fb)",
                        border: "1px solid var(--border)",
                        borderRadius: 16,
                        padding: 12,
                        display: "flex",
                        flexDirection: "column",
                        gap: 6
                      }}>
                        <div className="between" style={{ alignItems: "center" }}>
                          <span className="pill" style={{ backgroundColor: "#ecf5f2", color: "var(--primary-strong)", fontSize: "0.75rem", padding: "2px 8px" }}>
                            {b.aircraft.registration}
                          </span>
                          <span className="muted" style={{ fontSize: "0.8rem", fontWeight: 600 }}>
                            {formattedDate} · {formattedStartTime} - {isSameDay ? formattedEndTime : `${end.toLocaleDateString("it-IT", { day: "2-digit", month: "short" })} ${formattedEndTime}`}
                          </span>
                        </div>
                        <div style={{ fontSize: "0.9rem", fontWeight: 700, color: "var(--text)" }}>
                          {b.user.fullName || b.user.email} {isOwnBooking && <span className="muted" style={{ fontSize: "0.75rem", fontWeight: 500 }}>(tu)</span>}
                        </div>
                        {b.notes && (
                          <div style={{ 
                            fontSize: "0.78rem", 
                            fontStyle: "italic", 
                            color: "var(--muted)",
                            borderLeft: "2px solid var(--primary)",
                            paddingLeft: 6,
                            marginTop: 2,
                            whiteSpace: "nowrap",
                            textOverflow: "ellipsis",
                            overflow: "hidden"
                          }} title={b.notes}>
                            "{b.notes}"
                          </div>
                        )}
                      </div>
                    );
                  })
                )}
              </div>
              <button 
                type="button" 
                className="btn secondary" 
                style={{ width: "100%", borderRadius: 12, fontSize: "0.85rem", padding: "8px 12px" }}
                onClick={() => {
                  setActiveTab("BOOKINGS");
                  const today = new Date();
                  const pad = (n: number) => String(n).padStart(2, '0');
                  setSelectedFormDate(`${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`);
                  setVisibleBookingsCount(10);
                }}
              >
                Vai al calendario prenotazioni
              </button>
            </div>

            {/* Card: Ultimi utilizzi */}
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 16, height: "fit-content" }}>
              <div>
                <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.25rem", display: "flex", alignItems: "center", gap: 8 }}>
                  ✈️ Ultimi utilizzi
                </h2>
                <p className="muted" style={{ margin: 0, fontSize: "0.9rem" }}>
                  Ultimi 3 voli registrati dagli aerei societari.
                </p>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                {lastFlights.length === 0 ? (
                  <div className="muted" style={{ 
                    padding: 20, 
                    border: "1px dashed var(--border)", 
                    borderRadius: 16,
                    textAlign: "center",
                    fontSize: "0.95rem"
                  }}>
                    Nessun volo registrato di recente.
                  </div>
                ) : (
                  lastFlights.map((flight: any) => (
                    <div key={flight.id} style={{
                      background: "var(--bg, #f6f8fb)",
                      border: "1px solid var(--border)",
                      borderRadius: 16,
                      padding: 16,
                      display: "flex",
                      flexDirection: "column",
                      justifyContent: "space-between",
                      transition: "transform 0.2s, box-shadow 0.2s",
                      cursor: "default"
                    }}
                    onMouseEnter={(e) => {
                      e.currentTarget.style.transform = "translateY(-2px)";
                      e.currentTarget.style.boxShadow = "0 6px 20px rgba(20, 32, 51, 0.06)";
                    }}
                    onMouseLeave={(e) => {
                      e.currentTarget.style.transform = "translateY(0)";
                      e.currentTarget.style.boxShadow = "none";
                    }}>
                      <div>
                        <div className="between" style={{ marginBottom: 12 }}>
                          <span className="pill">
                            {flight.aircraftRegistration}
                          </span>
                          <span className="muted" style={{ fontSize: "0.8rem", fontWeight: 500 }} title={formatDateDisplay(flight.movement.date)}>
                            {daysFromDate(flight.movement.date)}
                          </span>
                        </div>
                        
                        <div style={{ fontWeight: 700, fontSize: "0.95rem", color: "var(--text)", marginBottom: 4 }}>
                          {flight.movement.user.fullName || flight.movement.user.email}
                        </div>
                        
                        <div style={{ fontSize: "0.85rem", color: "var(--muted)", marginBottom: 8, display: "flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                          <span>⏱️ {formatMinutes(flight.durationMinutes)}</span>
                          <span style={{ color: "var(--border)" }}>•</span>
                          <span>🛫 {flight.takeoffPlace || "?"} 🛬 {flight.arrivalPlace || "?"}</span>
                          {flight.isWorkshop && <span className="pill">Officina</span>}
                          {flight.movement.createdByName && (
                            <div style={{ flexBasis: "100%" }}>
                              <span className="pill" style={{ overflowWrap: "anywhere" }}>Inserito da {flight.movement.createdByName}</span>
                            </div>
                          )}
                        </div>
                      </div>

                      {flight.movement.notes && (
                        <div style={{ 
                          fontSize: "0.8rem", 
                          fontStyle: "italic", 
                          color: "var(--muted)",
                          borderLeft: "2px solid var(--primary)",
                          paddingLeft: 8,
                          marginTop: 4,
                          wordBreak: "break-word"
                        }}>
                          "{flight.movement.notes}"
                        </div>
                      )}
                    </div>
                  ))
                )}
              </div>
              <button 
                type="button" 
                className="btn secondary" 
                style={{ width: "100%", borderRadius: 12, fontSize: "0.85rem", padding: "8px 12px" }}
                onClick={() => {
                  setActiveTab("LOGBOOK");
                }}
              >
                Vai al logbook societario
              </button>
            </div>

          </div>

          {/* Colonna Destra: Bacheca Messaggi */}
          <div className="bacheca-content" style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <div className="card">
              <div className="between" style={{ alignItems: "flex-start", gap: 12 }}>
                <div>
                  <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.25rem" }}>Bacheca Messaggi</h2>
                  <p className="muted" style={{ margin: "0 0 20px 0", fontSize: "0.9rem" }}>
                    Messaggi e comunicazioni tra i soci.
                  </p>
                </div>
                <button
                  type="button"
                  onClick={() => setIsMessagesExpanded((prev) => !prev)}
                  className="btn secondary"
                  style={{ borderRadius: 12, fontSize: "0.85rem", padding: "8px 12px", display: "flex", alignItems: "center", justifyContent: "center", gap: 8, flexShrink: 0 }}
                  title={isMessagesExpanded ? "Comprimi bacheca messaggi" : "Espandi bacheca messaggi / Scrivi un messaggio"}
                >
                  {isMessagesExpanded ? (
                    <CollapseIcon size={18} />
                  ) : (
                    <>
                      <ExpandIcon size={18} />
                      <span className="muted" style={{ fontSize: "0.9rem" }}>/</span>
                      <PencilIcon size={18} />
                    </>
                  )}
                </button>
              </div>

            {isMessagesExpanded && (
              <form action={async (fd) => {
                const form = document.getElementById("message-form") as HTMLFormElement;
                await addMessage(partnership.id, fd);
                form?.reset();
              }} id="message-form" style={{ marginBottom: 24 }}>
                <div className="field">
                  <textarea
                    name="content"
                    className="textarea"
                    placeholder="Scrivi un messaggio a tutti i soci..."
                    required
                    style={{ minHeight: 80 }}
                  />
                </div>
                <div style={{ marginTop: 12, display: "flex", justifyContent: "flex-end" }}>
                  <SubmitButton>Invia messaggio</SubmitButton>
                </div>
              </form>
            )}

            <div style={isMessagesExpanded ? { display: "flex", flexDirection: "column", gap: 16, maxHeight: 420, overflowY: "auto", paddingRight: 4 } : { display: "flex", flexDirection: "column", gap: 16 }}>
              {partnership.messages?.length === 0 ? (
                <div className="muted" style={{ textAlign: "center", padding: "40px 0" }}>Nessun messaggio in bacheca. Rompi il ghiaccio!</div>
              ) : (
                (isMessagesExpanded ? partnership.messages : partnership.messages?.slice(0, 1))?.map((msg: any) => (
                  <div key={msg.id} style={{
                    background: msg.userId === currentUserId ? "var(--bg)" : "white",
                    border: "1px solid var(--border)",
                    borderRadius: 16,
                    padding: 16,
                    position: "relative"
                  }}>
                    <div className="between" style={{ marginBottom: 8 }}>
                      <div style={{ fontWeight: 600, fontSize: "0.95rem", color: "var(--primary-strong)" }}>
                        {msg.user?.fullName || msg.user?.email || "Utente"}
                      </div>
                      <div className="row" style={{ gap: 8 }}>
                        <div className="muted" style={{ fontSize: "0.85rem" }}>
                          {new Date(msg.createdAt).toLocaleString("it-IT", {
                            day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit"
                          })}
                        </div>
                        {(msg.userId === currentUserId || isAdmin) && (
                          <form 
                            action={deleteMessage.bind(null, partnership.id, msg.id)} 
                            style={{ opacity: 0.5, transition: "opacity 0.2s" }} 
                            onMouseEnter={(e) => e.currentTarget.style.opacity = "1"} 
                            onMouseLeave={(e) => e.currentTarget.style.opacity = "0.5"}
                            onSubmit={(e) => {
                              if (!window.confirm("Sei sicuro di voler eliminare questo messaggio?")) {
                                e.preventDefault();
                              }
                            }}
                          >
                            <button type="submit" className="icon-btn" style={{ background: "transparent", border: "none", color: "var(--danger)", width: 24, height: 24, display: "flex", alignItems: "center", justifyContent: "center", cursor: "pointer", padding: 0, margin: 0 }} title="Elimina">
                              ✕
                            </button>
                          </form>
                        )}
                      </div>
                    </div>
                    <div style={{ whiteSpace: "pre-wrap", lineHeight: 1.5, fontSize: "0.95rem" }}>
                      {msg.content}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

            {/* Widget carburante: a destra, dopo la bacheca messaggi e prima delle scadenze */}
                {fuelStatus.length > 0 && (
                <div className="card">
                  <div className="between" style={{ marginBottom: 12, gap: 12, flexWrap: "wrap" }}>
                    <h3 style={{ margin: 0 }}>⛽ Carburante</h3>
                    <Link href={"/new-refuel" as any} className="btn secondary" style={{ padding: "4px 10px", fontSize: 13 }}>
                      Registra rifornimento
                    </Link>
                  </div>
                  <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                    {fuelStatus.map((f: any) => (
                      <div key={f.aircraftId} style={{ borderTop: "1px solid var(--border)", paddingTop: 12 }}>
                        <div style={{ fontWeight: 700 }}>{f.registration} <span className="muted" style={{ fontWeight: 400 }}>({f.type})</span></div>
                        {!f.last && !f.onboardSource && !f.hangar ? (
                          <div className="muted" style={{ marginTop: 4 }}>
                            Nessun rifornimento registrato.{" "}
                            <Link href={"/new-refuel" as any}>Registra il primo rifornimento</Link>
                          </div>
                        ) : (
                          <div style={{ marginTop: 6, display: "flex", flexDirection: "column", gap: 2, fontSize: "0.9rem" }}>
                            {f.onboardSource && (() => {
                              const anchorLabel = `${f.onboardSource === "FLIGHT" ? "volo" : "rifornimento"} del ${formatDateDisplay(f.onboardAnchorAt).slice(0, 5)}`;
                              const rangeLine = f.burnLitersPerHour > 0 && f.estimatedLiters !== null && (
                                <div>Autonomia stimata: <RangeWithReserve hours={f.rangeHours} /></div>
                              );
                              if (f.reason === "NO_BURN") {
                                return (
                                  <>
                                    <div className="muted">
                                      A bordo adesso: n.d. — consumo non impostato
                                      {isAdmin && <> (<a href="#" onClick={(e) => { e.preventDefault(); setActiveTab("SETTINGS"); }}>imposta nelle impostazioni</a>)</>}
                                    </div>
                                    <div className="muted" style={{ fontSize: "0.8rem" }}>
                                      Ultimo dato certo: {formatLiters(f.onboardAnchorLiters)} ({anchorLabel}). Dopo: {f.flightsSince} {f.flightsSince === 1 ? "volo" : "voli"} ({formatHoursToHHMM(f.hoursSince)})
                                    </div>
                                    {f.enRouteSinceLiters > 0 && (
                                      <div className="muted" style={{ fontSize: "0.8rem" }}>Rifornimento in rotta: {formatLiters(f.enRouteSinceLiters)}</div>
                                    )}
                                  </>
                                );
                              }
                              const cap: number = f.tankCapacityLiters;
                              const hasBar = cap > 0 && f.estimatedLiters !== null;
                              const bar = hasBar ? (
                                <div style={{ display: "flex", flexDirection: "column", gap: 4, marginBottom: 4 }}>
                                  <div className="between" style={{ gap: 8, flexWrap: "wrap" }}>
                                    <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>{f.certain ? "A bordo" : "A bordo (stimata)"}</span>
                                    <span className="muted" style={{ fontSize: "0.8rem", whiteSpace: "nowrap" }}>capacità max {formatLiters(cap)}</span>
                                  </div>
                                  <ProgressBar
                                    percent={Math.min(100, Math.max(0, (f.estimatedLiters / cap) * 100))}
                                    color={
                                      f.burnLitersPerHour > 0 && typeof f.rangeHours === "number"
                                        ? f.rangeHours < FUEL_RANGE_RED_HOURS
                                          ? "var(--danger)"
                                          : f.rangeHours < FUEL_RANGE_AMBER_HOURS
                                            ? "var(--warning)"
                                            : "var(--primary)"
                                        : "var(--primary)"
                                    }
                                    striped={!f.certain}
                                    innerLabel={formatLiters(f.estimatedLiters)}
                                    outerLabel={formatLiters(Math.max(0, cap - f.estimatedLiters))}
                                    showInnerLabelWhenSmall
                                  />
                                </div>
                              ) : null;
                              const valueLine = !hasBar ? (
                                <div>
                                  {f.certain ? "A bordo" : "A bordo adesso (stimata)"}: <strong>{formatLiters(f.estimatedLiters)}</strong>
                                </div>
                              ) : null;
                              if (f.certain) {
                                return (
                                  <>
                                    {bar}
                                    {valueLine}
                                    {rangeLine}
                                    <div className="muted" style={{ fontSize: "0.8rem" }}>
                                      Dall&apos;ultimo {anchorLabel} · inserito{f.onboardAnchorAuthor ? ` da ${f.onboardAnchorAuthor}` : ""} alle {formatTimeDisplay(f.onboardAnchorAt)}
                                    </div>
                                  </>
                                );
                              }
                              return (
                                <>
                                  {bar}
                                  {valueLine}
                                  <div className="muted" style={{ fontSize: "0.8rem" }}>
                                    Da {formatLiters(f.onboardAnchorLiters)} ({anchorLabel}) − consumo di {f.flightsSince} {f.flightsSince === 1 ? "volo" : "voli"} ({formatHoursToHHMM(f.hoursSince)})
                                    {f.enRouteSinceLiters > 0 && <> + {formatLiters(f.enRouteSinceLiters)} di rifornimento in rotta</>}
                                  </div>
                                  {rangeLine}
                                </>
                              );
                            })()}
                            {f.hangar && (f.hangarCapacityLiters > 0 ? (
                              <div style={{ display: "flex", flexDirection: "column", gap: 4, marginTop: 8 }}>
                                <div className="between" style={{ gap: 8, flexWrap: "wrap" }}>
                                  <span style={{ fontWeight: 600, whiteSpace: "nowrap" }}>In hangar</span>
                                  <span className="muted" style={{ fontSize: "0.8rem", whiteSpace: "nowrap" }}>capacità max {formatLiters(f.hangarCapacityLiters)}</span>
                                </div>
                                <ProgressBar
                                  percent={Math.min(100, Math.max(0, (f.hangar.liters / f.hangarCapacityLiters) * 100))}
                                  color={
                                    f.hangar.liters < HANGAR_RED_LITERS
                                      ? "var(--danger)"
                                      : f.hangar.liters < HANGAR_AMBER_LITERS
                                        ? "var(--warning)"
                                        : "var(--primary)"
                                  }
                                  innerLabel={formatLiters(f.hangar.liters)}
                                  outerLabel={formatLiters(Math.max(0, f.hangarCapacityLiters - f.hangar.liters))}
                                  showInnerLabelWhenSmall
                                />
                                {f.totalRange && (
                                  <div style={{ marginTop: 4 }}>
                                    Autonomia totale stimata: <RangeWithReserve hours={f.totalRange.hours} />
                                    {f.totalRange.capped && <span className="muted"> (limitata alla capacità del serbatoio: {formatLiters(f.totalRange.liters)})</span>}
                                  </div>
                                )}
                                <div className="muted" style={{ fontSize: "0.8rem" }}>
                                  Dall&apos;ultimo {f.hangar.source === "FLIGHT" ? "volo" : "rifornimento"} del {formatDateDisplay(f.hangar.at).slice(0, 5)}
                                  {f.hangar.author ? ` · inserito da ${f.hangar.author}` : ""}
                                </div>
                              </div>
                            ) : (
                              <>
                                <div style={{ marginTop: 4 }}>In hangar: <strong>{formatLiters(f.hangar.liters)}</strong></div>
                                {f.totalRange && (
                                  <div style={{ marginTop: 4 }}>
                                    Autonomia totale stimata: <RangeWithReserve hours={f.totalRange.hours} />
                                    {f.totalRange.capped && <span className="muted"> (limitata alla capacità del serbatoio: {formatLiters(f.totalRange.liters)})</span>}
                                  </div>
                                )}
                              </>
                            ))}
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </div>
              )}

          {/* Card: Percentuale ore volate per scadenza manutenzione */}
          <div className="card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
            <div>
              <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.25rem", display: "flex", alignItems: "center", gap: 8 }}>
                🔧 Scadenze manutenzione a ore
              </h2>
              <p className="muted" style={{ margin: 0, fontSize: "0.9rem" }}>
                Ore volate rispetto alla prossima scadenza per ciascun intervallo.
              </p>
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              {maintenanceHoursProgress.length === 0 ? (
                <div className="muted" style={{
                  padding: 20,
                  border: "1px dashed var(--border)",
                  borderRadius: 16,
                  textAlign: "center",
                  fontSize: "0.95rem"
                }}>
                  Nessuna scadenza manutenzione basata sulle ore.
                </div>
              ) : (
                maintenanceHoursProgress.map((m) => (
                  <div key={m.key} style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                    <div className="between" style={{ alignItems: "center" }}>
                      <span style={{ fontWeight: 600, fontSize: "0.9rem" }}>
                        {m.aircraftRegistration} · {m.reminderDescription}
                      </span>
                      <span className="muted" style={{ fontSize: "0.8rem" }}>
                        ogni {m.hoursIntervalLabel}
                      </span>
                    </div>
                    <ProgressBar
                      percent={m.percent}
                      color={m.isOverdue ? "var(--danger)" : "var(--primary)"}
                      innerLabel={`${formatHoursToHHMM(m.hoursUsed)}h`}
                      outerLabel={m.isOverdue ? "SCADUTO" : `${formatHoursToHHMM(m.hoursRemaining)}h`}
                    />
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Card: Documentazione */}
            <div className="card" style={{ display: "flex", flexDirection: "column", gap: 16 }}>
              <div>
                <h2 style={{ marginTop: 0, marginBottom: 8, fontSize: "1.25rem", display: "flex", alignItems: "center", gap: 8 }}>
                  📄 Documentazione
                </h2>
                <p className="muted" style={{ margin: 0, fontSize: "0.9rem" }}>
                  Documenti e manuali dei velivoli societari.
                </p>
              </div>

              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                {(() => {
                  const aircraftsWithDocs = (partnership.aircrafts || []).filter(
                    (a: any) => a.documents && a.documents.length > 0
                  );

                  if (aircraftsWithDocs.length === 0) {
                    return (
                      <div className="muted" style={{ 
                        padding: 20, 
                        border: "1px dashed var(--border)", 
                        borderRadius: 16,
                        textAlign: "center",
                        fontSize: "0.95rem"
                      }}>
                        Nessun documento disponibile.
                      </div>
                    );
                  }

                  return aircraftsWithDocs.map((a: any) => (
                    <div key={a.id} style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div style={{ display: "flex", alignItems: "center" }}>
                        <span className="pill" style={{ backgroundColor: "var(--bg)", color: "var(--text)", fontSize: "0.75rem", padding: "2px 8px", fontWeight: 600 }}>
                          {a.registration}
                        </span>
                      </div>
                      <div style={{ display: "flex", flexDirection: "column", gap: 6, paddingLeft: 4 }}>
                        {a.documents.map((doc: any) => (
                          <div key={doc.id} style={{ display: "flex", alignItems: "center", gap: 6, fontSize: "0.85rem" }}>
                            <span>📄</span>
                            <a 
                              href={`/api/documents/${doc.id}`} 
                              target="_blank" 
                              rel="noopener noreferrer"
                              style={{ color: "var(--primary-strong)", textDecoration: "none", fontWeight: 500 }}
                              onMouseEnter={(e) => e.currentTarget.style.textDecoration = "underline"}
                              onMouseLeave={(e) => e.currentTarget.style.textDecoration = "none"}
                            >
                              {doc.name}
                            </a>
                            <span className="muted" style={{ fontSize: "0.75rem" }}>
                              ({formatBytes(doc.size)})
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  ));
                })()}
              </div>
            </div>
        </div>
      </div>
    </div>
  )}

      {activeTab === "BOOKINGS" && (() => {
        const now = new Date();
        const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0);

        // Filter and sort bookings chronologically starting from today
        const activeBookings = (partnership.bookings || [])
          .filter((b: any) => new Date(b.endTime) >= startOfToday)
          .sort((a: any, b: any) => new Date(a.startTime).getTime() - new Date(b.startTime).getTime());

        const hasMoreBookings = activeBookings.length > visibleBookingsCount;
        const displayedBookings = activeBookings.slice(0, visibleBookingsCount);

        // Group bookings by date
        const getGroupedBookings = (bookings: any[]) => {
          const groups: { [key: string]: { dateObj: Date; bookings: any[] } } = {};
          
          // Always ensure today is in the groups list
          const today = new Date();
          const todayParts = getRomeDateTimeParts(today);
          const todayKey = `${todayParts.year}-${todayParts.month}-${todayParts.day}`;
          groups[todayKey] = {
            dateObj: today,
            bookings: []
          };
          
          bookings.forEach((b) => {
            const startParts = getRomeDateTimeParts(new Date(b.startTime));
            const dateKey = `${startParts.year}-${startParts.month}-${startParts.day}`;
            if (!groups[dateKey]) {
              groups[dateKey] = {
                dateObj: new Date(b.startTime),
                bookings: []
              };
            }
            groups[dateKey].bookings.push(b);
          });

          return Object.keys(groups)
            .sort((a, b) => {
              const [yA, mA, dA] = a.split('-').map(Number);
              const [yB, mB, dB] = b.split('-').map(Number);
              return new Date(yA, mA, dA).getTime() - new Date(yB, mB, dB).getTime();
            })
            .map((key) => {
              const { dateObj, bookings } = groups[key];
              const dateStr = dateObj.toLocaleDateString("it-IT", {
                timeZone: "Europe/Rome",
                weekday: "long",
                day: "numeric",
                month: "long",
                year: "numeric"
              });
              let capitalizedDateStr = dateStr.charAt(0).toUpperCase() + dateStr.slice(1);
              
              const dateParts = getRomeDateTimeParts(dateObj);
              const isToday = dateParts.day === todayParts.day &&
                              dateParts.month === todayParts.month &&
                              dateParts.year === todayParts.year;
              if (isToday) {
                capitalizedDateStr += " (Oggi)";
              }

              return {
                dateKey: key,
                dateStr: capitalizedDateStr,
                dateObj,
                bookings
              };
            });
        };

        const formatDateObjToYYYYMMDD = (date: Date) => {
          const pad = (n: number) => String(n).padStart(2, '0');
          return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
        };

        const formatBookingTimeRange = (startStr: string, endStr: string) => {
          const start = new Date(startStr);
          const end = new Date(endStr);
          const startTimeStr = formatTime(startStr);
          const endTimeStr = formatTime(endStr);

          const isSameDay = start.getDate() === end.getDate() &&
                            start.getMonth() === end.getMonth() &&
                            start.getFullYear() === end.getFullYear();

          if (isSameDay) {
            return `${startTimeStr} - ${endTimeStr}`;
          } else {
            return `${formatDateShort(startStr)} ${startTimeStr} - ${formatDateShort(endStr)} ${endTimeStr}`;
          }
        };

        const groupedBookings = getGroupedBookings(displayedBookings);

        return (
          <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <style dangerouslySetInnerHTML={{ __html: `
              .bookings-layout {
                display: grid;
                grid-template-columns: 1fr;
                gap: 24px;
                align-items: start;
              }
              @media (min-width: 1024px) {
                .bookings-layout {
                  grid-template-columns: 1.25fr 1fr;
                  gap: 24px;
                }
              }
              .bookings-agenda-col {
                width: 100%;
                display: flex;
                flex-direction: column;
                gap: 20px;
              }
              .bookings-form-col {
                width: 100%;
                display: flex;
                flex-direction: column;
                gap: 24px;
                position: sticky;
                top: 80px;
              }
              .agenda-date-group {
                background: var(--card);
                border: 1px solid var(--border);
                border-radius: 20px;
                padding: 20px;
                box-shadow: 0 4px 18px rgba(20, 32, 51, 0.03);
              }
              .agenda-date-header {
                font-size: 1.05rem;
                font-weight: 800;
                color: var(--text);
                margin: 0 0 16px 0;
                padding-bottom: 10px;
                border-bottom: 1px solid var(--border);
                display: flex;
                justify-content: space-between;
                align-items: center;
              }
              .agenda-date-select-btn {
                background: none;
                border: none;
                color: var(--primary);
                font-weight: 700;
                font-size: 0.8rem;
                cursor: pointer;
                padding: 4px 8px;
                border-radius: 8px;
                transition: all 0.2s;
                border: 1px solid transparent;
              }
              .agenda-date-select-btn:hover {
                background-color: rgba(31, 111, 91, 0.08);
                border-color: rgba(31, 111, 91, 0.15);
              }
              .agenda-booking-item {
                background: var(--bg);
                border: 1px solid var(--border);
                border-radius: 16px;
                padding: 14px 16px;
                margin-bottom: 12px;
                display: flex;
                justify-content: space-between;
                align-items: flex-start;
                gap: 16px;
                transition: transform 0.2s, box-shadow 0.2s;
              }
              .agenda-booking-item:last-child {
                margin-bottom: 0;
              }
              .agenda-booking-item:hover {
                transform: translateY(-1px);
                box-shadow: 0 4px 12px rgba(20, 32, 51, 0.04);
              }
              .agenda-empty-state {
                padding: 48px 24px;
                border: 1px dashed var(--border);
                background: var(--card);
                border-radius: 20px;
                text-align: center;
                color: var(--muted);
              }
            ` }} />

            {bookingError && (
              <div className="error" style={{
                backgroundColor: "rgba(180, 35, 24, 0.08)",
                border: "1px solid rgba(220, 38, 38, 0.2)",
                borderRadius: 16,
                padding: "12px 20px",
                fontWeight: 600,
                fontSize: "0.95rem"
              }}>
                ⚠️ {bookingError}
              </div>
            )}
            {bookingSuccess && (
              <div className="success" style={{
                backgroundColor: "rgba(31, 111, 91, 0.08)",
                border: "1px solid rgba(31, 111, 91, 0.2)",
                borderRadius: 16,
                padding: "12px 20px",
                fontWeight: 600,
                fontSize: "0.95rem"
              }}>
                ✅ {bookingSuccess}
              </div>
            )}

            <div className="bookings-layout">
              {/* Colonna Sinistra: Elenco Agenda */}
              <div className="bookings-agenda-col">
                <div>
                  <h2 style={{ margin: 0, fontSize: "1.35rem" }}>Calendario Prenotazioni</h2>
                  <p className="muted" style={{ margin: "4px 0 0 0", fontSize: "0.9rem" }}>
                    Tutte le prenotazioni in corso e future dei velivoli societari.
                  </p>
                </div>

                {activeBookings.length === 0 ? (
                  <div className="agenda-empty-state">
                    <span style={{ fontSize: "2.5rem", display: "block", marginBottom: 12 }}>📅</span>
                    <h3 style={{ margin: 0, fontSize: "1.1rem", fontWeight: 700, color: "var(--text)" }}>Nessuna prenotazione futura</h3>
                    <p style={{ fontSize: "0.88rem", marginTop: 6, marginBottom: 0 }}>
                      Non ci sono prenotazioni registrate da oggi in poi. Usa il modulo a destra per effettuarne una!
                    </p>
                  </div>
                ) : (
                  <>
                    <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                      {groupedBookings.map((group) => (
                        <div key={group.dateKey} className="agenda-date-group">
                          <h3 className="agenda-date-header">
                            <span>📅 {group.dateStr}</span>
                            <button
                              type="button"
                              className="agenda-date-select-btn"
                              onClick={() => setSelectedFormDate(formatDateObjToYYYYMMDD(group.dateObj))}
                            >
                              Seleziona data
                            </button>
                          </h3>

                          <div>
                            {group.bookings.length === 0 ? (
                              <div style={{
                                padding: "12px 16px",
                                border: "1px dashed var(--border)",
                                borderRadius: 16,
                                color: "var(--muted)",
                                fontSize: "0.88rem",
                                fontStyle: "italic",
                                backgroundColor: "var(--bg)"
                              }}>
                                Nessuna prenotazione per oggi
                              </div>
                            ) : (
                              group.bookings.map((b: any) => {
                                const isOwnBooking = b.userId === currentUserId;
                                const canDelete = isOwnBooking || isAdmin;

                                return (
                                  <div key={b.id} className="agenda-booking-item">
                                    <div style={{ flex: 1 }}>
                                      <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 6 }}>
                                        <span className="pill" style={{ backgroundColor: "#ecf5f2", color: "var(--primary-strong)" }}>
                                          {b.aircraft.registration} ({b.aircraft.type})
                                        </span>
                                      </div>
                                      <div style={{ fontWeight: 700, fontSize: "0.92rem", marginBottom: 2 }}>
                                        {b.user.fullName || b.user.email} {isOwnBooking && <span className="muted" style={{ fontSize: "0.8rem", fontWeight: 500 }}>(tu)</span>}
                                      </div>
                                      <div style={{ fontSize: "0.85rem", color: "var(--muted)", marginBottom: 6 }}>
                                        ⏱ {formatBookingTimeRange(b.startTime, b.endTime)}
                                      </div>
                                      {b.notes && (
                                        <div style={{
                                          fontSize: "0.85rem",
                                          fontStyle: "italic",
                                          color: "var(--muted)",
                                          borderLeft: "2px solid var(--primary)",
                                          paddingLeft: 8,
                                          marginTop: 4,
                                          wordBreak: "break-word"
                                        }}>
                                          "{b.notes}"
                                        </div>
                                      )}
                                    </div>
                                    {canDelete && (
                                      <div style={{ display: "flex", gap: 8 }}>
                                        <button
                                          type="button"
                                          className="btn secondary"
                                          style={{
                                            padding: "6px 12px",
                                            fontSize: "0.8rem",
                                            borderRadius: 10,
                                            fontWeight: 600
                                          }}
                                          onClick={() => {
                                            const startLocal = formatDateTimeInput(b.startTime);
                                            const endLocal = formatDateTimeInput(b.endTime);
                                            
                                            setEditingBooking({
                                              id: b.id,
                                              aircraftId: b.aircraftId,
                                              startTime: startLocal,
                                              endTime: endLocal,
                                              notes: b.notes || "",
                                              userId: b.userId
                                            });
                                            
                                            const formCol = document.querySelector(".bookings-form-col");
                                            if (formCol) {
                                              formCol.scrollIntoView({ behavior: "smooth" });
                                            }
                                          }}
                                        >
                                          Modifica
                                        </button>
                                        <button
                                          type="button"
                                          className="btn secondary danger"
                                          style={{
                                            padding: "6px 12px",
                                            fontSize: "0.8rem",
                                            borderRadius: 10,
                                            color: "var(--danger)",
                                            borderColor: "rgba(180, 35, 24, 0.2)",
                                            background: "rgba(180, 35, 24, 0.05)"
                                          }}
                                          disabled={isDeletingBookingId === b.id}
                                          onClick={() => handleDeleteBooking(b.id)}
                                        >
                                          {isDeletingBookingId === b.id ? "Eliminazione..." : "Elimina"}
                                        </button>
                                      </div>
                                    )}
                                  </div>
                                );
                              })
                            )}
                          </div>
                        </div>
                      ))}
                    </div>

                    {hasMoreBookings && (
                      <div style={{ display: "flex", justifyContent: "center", marginTop: 8 }}>
                        <button
                          type="button"
                          className="btn secondary"
                          style={{ padding: "10px 24px", borderRadius: 12, fontWeight: 700 }}
                          onClick={() => setVisibleBookingsCount((prev) => prev + 10)}
                        >
                          Mostra altre prenotazioni ({activeBookings.length - visibleBookingsCount} rimanenti)
                        </button>
                      </div>
                    )}
                  </>
                )}
              </div>

              {/* Colonna Destra: Modulo Inserimento */}
              <div className="bookings-form-col">
                <div className="card" style={{ margin: 0 }}>
                  <h3 style={{ marginTop: 0, marginBottom: 16, fontSize: "1.15rem", borderBottom: "1px solid var(--border)", paddingBottom: 10 }}>
                    {editingBooking ? "✏️ Modifica Prenotazione" : "➕ Nuova Prenotazione"}
                  </h3>

                  {partnership.aircrafts.length === 0 ? (
                    <div className="muted" style={{ fontSize: "0.92rem", padding: "16px 0" }}>
                      ⚠️ Non ci sono aerei registrati in questa società. Aggiungine uno nel tab <strong>Aerei e Costi</strong> prima di prenotare.
                    </div>
                  ) : (
                    <form
                      key={editingBooking ? editingBooking.id : `${selectedFormDate}_${prefillAircraftId || ''}_${prefillStartTime || ''}`}
                      onSubmit={editingBooking ? handleUpdateBooking : handleAddBooking}
                      className="grid"
                      style={{ gap: 16 }}
                    >
                      <div className="field">
                        <label style={{ fontWeight: 600, fontSize: "0.88rem" }}>Seleziona Aereo</label>
                        <select
                          name="aircraftId"
                          className="select"
                          required
                          defaultValue={editingBooking ? editingBooking.aircraftId : (prefillAircraftId || undefined)}
                          style={{ borderRadius: 12 }}
                        >
                          {partnership.aircrafts.map((a: any) => (
                            <option key={a.id} value={a.id}>
                              {a.registration} ({a.type})
                            </option>
                          ))}
                        </select>
                      </div>

                      {isAdmin && (
                        <div className="field">
                          <label style={{ fontWeight: 600, fontSize: "0.88rem" }}>Socio</label>
                          <select
                            name="userId"
                            className="select"
                            required
                            defaultValue={editingBooking ? editingBooking.userId : currentUserId}
                            style={{ borderRadius: 12 }}
                          >
                            {partnership.members.map((m: any) => (
                              <option key={m.userId} value={m.userId}>
                                {m.user.fullName || m.user.email} {m.userId === currentUserId ? " (Tu)" : ""}
                              </option>
                            ))}
                          </select>
                        </div>
                      )}

                      <div className="grid grid-2" style={{ gap: 16 }}>
                        <div className="field">
                          <label style={{ fontWeight: 600, fontSize: "0.88rem" }}>Inizio (Data e Ora)</label>
                          <input
                            type="datetime-local"
                            name="startTime"
                            className="input"
                            required
                            defaultValue={editingBooking ? editingBooking.startTime : (prefillStartTime || `${selectedFormDate}T09:00`)}
                            style={{ borderRadius: 12 }}
                          />
                        </div>
                        <div className="field">
                          <label style={{ fontWeight: 600, fontSize: "0.88rem" }}>Fine (Data e Ora)</label>
                          <input
                            type="datetime-local"
                            name="endTime"
                            className="input"
                            required
                            defaultValue={editingBooking ? editingBooking.endTime : (prefillEndTime || `${selectedFormDate}T11:00`)}
                            style={{ borderRadius: 12 }}
                          />
                        </div>
                      </div>

                      <div className="field">
                        <label style={{ fontWeight: 600, fontSize: "0.88rem" }}>Note (Opzionale)</label>
                        <textarea
                          name="notes"
                          className="textarea"
                          placeholder="Es: volo locale con passeggero, addestramento, ecc."
                          defaultValue={editingBooking ? editingBooking.notes : (prefillNotes || "")}
                          style={{ minHeight: 60, borderRadius: 12 }}
                        />
                      </div>

                      <div style={{ display: "flex", justifyContent: "flex-end", gap: 12, marginTop: 8 }}>
                        {editingBooking && (
                          <button
                            type="button"
                            className="btn secondary"
                            style={{ borderRadius: 12 }}
                            onClick={() => setEditingBooking(null)}
                          >
                            Annulla
                          </button>
                        )}
                        <SubmitButton disabled={isSubmittingBooking}>
                          {editingBooking
                            ? (isSubmittingBooking ? "Salvataggio..." : "Salva Modifiche")
                            : (isSubmittingBooking ? "Prenotazione in corso..." : "Prenota Aereo")}
                        </SubmitButton>
                      </div>
                    </form>
                  )}
                </div>
              </div>
            </div>
          </div>
        );
      })()}

      {activeTab === "LOGBOOK" && (() => {
        const filteredFlights = partnershipFlights.filter((flight: any) => {
          if (logbookAircraft && flight.aircraftRegistration !== logbookAircraft) {
            return false;
          }
          if (logbookPilot && flight.movement.user.id !== logbookPilot) {
            return false;
          }
          if (logbookSearch) {
            const q = logbookSearch.toLowerCase();
            const pilotName = (flight.movement.user.fullName || "").toLowerCase();
            const pilotEmail = (flight.movement.user.email || "").toLowerCase();
            const notes = (flight.movement.notes || "").toLowerCase();
            const takeoff = (flight.takeoffPlace || "").toLowerCase();
            const arrival = (flight.arrivalPlace || "").toLowerCase();
            const reg = (flight.aircraftRegistration || "").toLowerCase();
            const type = (flight.aircraftType || "").toLowerCase();
            const instr = (flight.instructorName || "").toLowerCase();
            const pass = (flight.passengerName || "").toLowerCase();

            if (
              !pilotName.includes(q) &&
              !pilotEmail.includes(q) &&
              !notes.includes(q) &&
              !takeoff.includes(q) &&
              !arrival.includes(q) &&
              !reg.includes(q) &&
              !type.includes(q) &&
              !instr.includes(q) &&
              !pass.includes(q)
            ) {
              return false;
            }
          }
          return true;
        });

        const filteredFuelLogs = fuelLogs.filter((l: any) => !logbookAircraft || l.aircraftRegistration === logbookAircraft);

        return (
          <>
          <div className="card">
            <div style={{ marginBottom: 24 }}>
              <h2 style={{ marginTop: 0, marginBottom: 8 }}>Logbook Voli</h2>
              <div className="muted">Registro storico di tutti i voli effettuati con gli aeromobili della società.</div>
            </div>

            {/* Barra dei Filtri */}
            <div className="row" style={{ gap: 12, marginBottom: 24, flexWrap: "wrap", alignItems: "flex-end" }}>
              <div style={{ flex: "1 1 200px" }}>
                <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 6 }}>Velivolo</label>
                <select 
                  className="select" 
                  value={logbookAircraft} 
                  onChange={e => setLogbookAircraft(e.target.value)}
                  style={{ width: "100%", height: "40px" }}
                >
                  <option value="">Tutti i velivoli</option>
                  {partnership.aircrafts?.map((a: any) => (
                    <option key={a.id} value={a.registration}>{a.registration} ({a.type})</option>
                  ))}
                </select>
              </div>

              <div style={{ flex: "1 1 200px" }}>
                <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 6 }}>Pilota</label>
                <select 
                  className="select" 
                  value={logbookPilot} 
                  onChange={e => setLogbookPilot(e.target.value)}
                  style={{ width: "100%", height: "40px" }}
                >
                  <option value="">Tutti i piloti</option>
                  {partnership.members?.map((m: any) => (
                    <option key={m.id} value={m.user.id}>{m.user.fullName || m.user.email}</option>
                  ))}
                </select>
              </div>

              <div style={{ flex: "2 1 300px" }}>
                <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 6 }}>Cerca nelle note o dettagli</label>
                <input 
                  type="text" 
                  className="input" 
                  placeholder="Cerca per note, aeroporto, pilota..." 
                  value={logbookSearch} 
                  onChange={e => setLogbookSearch(e.target.value)}
                  style={{ width: "100%", height: "40px" }}
                />
              </div>
            </div>

            {/* Messaggio Disallineamenti */}
            {(mismatches.startMismatches.size > 0 || mismatches.endMismatches.size > 0 || partnershipFlights.some((f: any) => f.hobbsStartMinutes == null || f.hobbsEndMinutes == null)) && (
              <div style={{
                backgroundColor: "rgba(239, 68, 68, 0.1)",
                border: "1px solid rgb(239, 68, 68)",
                borderRadius: "8px",
                padding: "12px 16px",
                marginBottom: "20px",
                color: "rgb(220, 38, 38)",
                fontSize: "0.9rem",
                fontWeight: 500,
                display: "flex",
                alignItems: "center",
                gap: 10
              }}>
                <span style={{ fontSize: "1.2rem" }}>⚠️</span>
                <div>
                  <strong>Attenzione disallineamento orametri:</strong> Sono stati rilevati dei disallineamenti tra gli orametri finali ed iniziali di alcuni voli consecutivi (evidenziati in <strong>rosso</strong>). Si prega di verificare e correggere i dati dei voli interessati.
                </div>
              </div>
            )}

            {/* Tabella Voli */}
            <div style={{ overflowX: "auto" }}>
              <table className="table logbook-table">
                <thead>
                  <tr>
                    <th>Data</th>
                    <th>Pilota</th>
                    <th>Dettagli</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredFlights.length === 0 ? (
                    <tr>
                      <td colSpan={3} className="muted" style={{ textAlign: "center", padding: 32 }}>
                        Nessun volo trovato con i filtri selezionati.
                      </td>
                    </tr>
                  ) : (
                    filteredFlights.map((flight: any) => {
                      const pilotName = flight.movement.user.fullName || flight.movement.user.email;
                      const dateObj = new Date(flight.movement.date);
                      return (
                        <tr key={flight.id}>
                          {/* 1. DATA */}
                          <td style={{ whiteSpace: "nowrap" }}>
                            <div className="inline-meta" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <CalendarIcon size={16} />
                              <span>{formatDateDisplay(flight.movement.date)}</span>
                            </div>
                            <br />
                            <div className="inline-meta" style={{ display: "inline-flex", alignItems: "center", gap: 6 }}>
                              <span>🕒</span>
                              <span>{dateObj.toLocaleTimeString("it-IT", { hour: "2-digit", minute: "2-digit" })}</span>
                            </div>
                          </td>

                          {/* 2. PILOTA */}
                          <td style={{ fontWeight: 600 }}>
                            {pilotName}
                          </td>

                          {/* 3. DETTAGLI CARD */}
                          <td>
                            <div style={{ display: "flex", justifyContent: "space-between", alignItems: "flex-start", gap: 12 }}>
                              <div style={{ flex: 1 }}>
                                <div className="grid grid-2">
                                  {/* Left column: aircraft and route */}
                                  <div>
                                    <div style={{ fontWeight: 700, display: "flex", alignItems: "center", gap: 6 }}>
                                      <span>✈️ {flight.aircraftRegistration}</span>
                                      <span style={{ color: "var(--border)" }}>•</span>
                                      <span>⏱️ {formatMinutes(flight.durationMinutes)}</span>
                                    </div>
                                    <div style={{ marginTop: 6, display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
                                      <span>🛫 {flight.takeoffPlace || "?"}</span>
                                      <span className="muted">·</span>
                                      <span>🛬 {flight.arrivalPlace || "?"}</span>
                                      {flight.isWorkshop && <span className="pill">Officina</span>}
                                    </div>
                                    {flight.movement.createdByName && (
                                      <div style={{ marginTop: 6 }}>
                                        <span className="pill" style={{ overflowWrap: "anywhere" }}>Inserito da {flight.movement.createdByName}</span>
                                      </div>
                                    )}
                                  </div>

                                  {/* Right column: hobbs and crew */}
                                  <div>
                                    {(() => {
                                      const orametro = getFlightOrametro(flight);
                                      if (!orametro) return null;
                                      const isStartMismatched = mismatches.startMismatches.has(flight.id) || orametro.start === null;
                                      const isEndMismatched = mismatches.endMismatches.has(flight.id) || orametro.end === null;
                                      return (
                                        <div className="muted" style={{ fontSize: "0.85rem", fontWeight: 500 }}>
                                          Oram.:{" "}
                                          <span 
                                            style={isStartMismatched ? { color: "red", fontWeight: "bold" } : undefined}
                                            title={isStartMismatched ? "L'orametro iniziale non corrisponde all'orametro finale del volo precedente o è mancante." : undefined}
                                          >
                                            {orametro.start !== null ? formatHoursToHHMM(orametro.start) : "?"}
                                          </span>
                                          {" ➔ "}
                                          <span 
                                            style={isEndMismatched ? { color: "red", fontWeight: "bold" } : undefined}
                                            title={isEndMismatched ? "L'orametro finale non corrisponde all'orametro iniziale del volo successivo o è mancante." : undefined}
                                          >
                                            {orametro.end !== null ? formatHoursToHHMM(orametro.end) : "?"}
                                          </span>
                                        </div>
                                      );
                                    })()}
                                    {(flight.instructorName || flight.passengerName) && (
                                      <div className="muted" style={{ fontSize: "0.85rem", marginTop: 4 }}>
                                        {flight.instructorName ? `👨‍✈️ Istr. ${flight.instructorName}` : `👤 Pass. ${flight.passengerName}`}
                                      </div>
                                    )}
                                  </div>
                                </div>
                                
                                {/* Notes at the bottom */}
                                {flight.movement.notes && (
                                  <div style={{ 
                                    fontSize: "0.85rem", 
                                    fontStyle: "italic", 
                                    color: "var(--muted)",
                                    borderLeft: "2px solid var(--primary)",
                                    paddingLeft: 8,
                                    marginTop: 10,
                                    wordBreak: "break-word"
                                  }}>
                                    Note: {flight.movement.notes}
                                  </div>
                                )}
                              </div>

                              {(() => {
                                const canEdit = flight.movement.userId === currentUserId || isAdmin;
                                if (!canEdit) return null;
                                const backUrl = encodeURIComponent(`/societa/${partnership.id}?tab=LOGBOOK`);
                                return (
                                  <a
                                    className="btn secondary icon-btn"
                                    href={`/edit-flight/${flight.movement.id}?backTo=${backUrl}`}
                                    aria-label="Modifica"
                                    title="Modifica volo"
                                    style={{ padding: "6px 8px", minWidth: "auto", height: "auto" }}
                                  >
                                    <PencilIcon size={16} />
                                  </a>
                                );
                              })()}
                            </div>
                          </td>
                        </tr>
                      );
                    })
                  )}
                </tbody>
              </table>
            </div>
          </div>

          <div className="card" style={{ marginTop: 24 }}>
            <div style={{ marginBottom: 16 }}>
              <h2 style={{ marginTop: 0, marginBottom: 8 }}>⛽ Rifornimenti</h2>
              <div className="muted">Registro dei rifornimenti (rispetta il filtro per velivolo qui sopra).</div>
            </div>
            {filteredFuelLogs.length === 0 ? (
              <div className="muted">Nessun rifornimento registrato.</div>
            ) : (
              <div style={{ overflowX: "auto" }}>
                <table className="table">
                  <thead>
                    <tr>
                      <th>Data</th>
                      <th>Velivolo</th>
                      <th>Taniche (L)</th>
                      <th>Aereo (L)</th>
                      <th>Prezzo</th>
                      <th>Registrato da</th>
                      <th></th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredFuelLogs.map((l: any) => {
                      const canDelete = l.userId === currentUserId || isAdmin;
                      return (
                        <tr key={l.id}>
                          <td>{formatDateDisplay(l.refueledAt)} {formatTimeDisplay(l.refueledAt)}</td>
                          <td>{l.aircraftRegistration} ({l.aircraftType})</td>
                          <td>
                            {l.tanksBeforeLiters !== null ? `${formatLiters(l.tanksBeforeLiters)} → ` : ""}{formatLiters(l.tanksAfterLiters)}
                            {l.kind === "TANKS" && l.filledLiters !== null && l.filledLiters !== undefined ? ` (+${formatLiters(l.filledLiters)})` : ""}
                          </td>
                          <td>{l.kind === "TANKS" ? "—" : <>{l.aircraftBeforeLiters !== null ? `${formatLiters(l.aircraftBeforeLiters)} → ` : ""}{formatLiters(l.aircraftAfterLiters)}</>}</td>
                          <td>{l.pricePaid !== null && l.pricePaid !== undefined ? `€ ${l.pricePaid.toFixed(2)}` : "—"}</td>
                          <td>{l.author || "Utente rimosso"}</td>
                          <td>
                            {canDelete && (
                              <form action={deleteRefuel}>
                                <input type="hidden" name="logId" value={l.id} />
                                <DeleteMovementButton
                                  iconOnly
                                  label="Elimina rifornimento"
                                  confirmMessage={"Sei sicuro di voler eliminare questo rifornimento?" + (l.hasExpense ? " Verrà eliminata anche la spesa collegata." : "") + " L'operazione non si può annullare."}
                                />
                              </form>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>
          </>
        );
      })()}

      

      {activeTab === "REPORT" && (
        <div className="card">
          <div className="between" style={{ marginBottom: 24 }}>
            <div>
              <h2 style={{ marginTop: 0 }}>Rendiconto Mensile</h2>
              <div className="muted">Contributo per costi fissi e ore volate.</div>
            </div>

            <div className="row" style={{ gap: 8, flexWrap: "wrap", justifyContent: "flex-start", width: "100%", maxWidth: "fit-content" }}>
              {/* Gruppo Select */}
              <div className="row" style={{ gap: 8, flexWrap: "nowrap", flexGrow: 1, minWidth: "250px" }}>
                <select className="select" value={reportMonth} onChange={e => setReportMonth(Number(e.target.value))} style={{ flexGrow: 1, minWidth: "150px", height: "40px" }}>
                  {Array.from({ length: 12 }).map((_, i) => {
                    const mName = new Date(0, i).toLocaleString('it-IT', { month: 'long' });
                    const capitalized = mName.charAt(0).toUpperCase() + mName.slice(1);
                    const isCurrent = i === new Date().getMonth() && reportYear === new Date().getFullYear();
                    return (
                      <option key={i} value={i}>
                        {capitalized}{isCurrent ? " (corrente)" : ""}
                      </option>
                    );
                  })}
                </select>

                <select className="select" value={reportYear} onChange={e => setReportYear(Number(e.target.value))} style={{ width: "90px", height: "40px" }}>
                  {Array.from({ length: 5 }).map((_, idx) => {
                    const y = new Date().getFullYear() - 2 + idx;
                    return (
                      <option key={y} value={y}>{y}</option>
                    );
                  })}
                  {reportYear < new Date().getFullYear() - 2 && (
                    <option value={reportYear}>{reportYear}</option>
                  )}
                  {reportYear > new Date().getFullYear() + 2 && (
                    <option value={reportYear}>{reportYear}</option>
                  )}
                </select>
              </div>

              {/* Gruppo Pulsanti */}
              <div className="row" style={{ gap: 8, flexWrap: "nowrap", justifyContent: "center" }}>
                <button 
                  type="button" 
                  className="btn secondary" 
                  style={{ padding: "8px 12px", display: "flex", alignItems: "center", justifyContent: "center", minWidth: "36px", height: "40px" }}
                  onClick={() => {
                    if (reportMonth === 0) {
                      setReportMonth(11);
                      setReportYear(reportYear - 1);
                    } else {
                      setReportMonth(reportMonth - 1);
                    }
                  }}
                  title="Mese precedente"
                >
                  ◀
                </button>

                <button 
                  type="button" 
                  className="btn secondary" 
                  style={{ padding: "8px 16px", fontWeight: 600, height: "40px", display: "flex", alignItems: "center" }}
                  onClick={() => {
                    setReportMonth(new Date().getMonth());
                    setReportYear(new Date().getFullYear());
                  }}
                  title="Torna al mese corrente"
                >
                  Corrente
                </button>

                <button 
                  type="button" 
                  className="btn secondary" 
                  style={{ padding: "8px 12px", display: "flex", alignItems: "center", justifyContent: "center", minWidth: "36px", height: "40px" }}
                  onClick={() => {
                    if (reportMonth === 11) {
                      setReportMonth(0);
                      setReportYear(reportYear + 1);
                    } else {
                      setReportMonth(reportMonth + 1);
                    }
                  }}
                  title="Mese successivo"
                >
                  ▶
                </button>
              </div>
            </div>
          </div>

          {isLoadingReport ? (
            <div className="muted">Caricamento in corso...</div>
          ) : reportData ? (
            <>
              <div className="grid grid-2" style={{ marginBottom: 24 }}>
                <div className="card" style={{ background: "var(--bg-secondary)" }}>
                  <div className="muted">Totale costi fissi (Mese)</div>
                  <div className="big-number">€ {reportData.fixedCostTotal.toFixed(2)}</div>
                </div>
                <div className="card" style={{ background: "var(--bg-secondary)" }}>
                  <div className="muted">Quota fissa per socio ({partnership.members.length == 1 ? `1 socio` : `${partnership.members.length} soci`})</div>
                  <div className="big-number">€ {reportData.fixedCostPerMember.toFixed(2)}</div>
                </div>
              </div>

              <table className="table report-table">
                <thead>
                  <tr>
                    <th>Socio</th>
                    <th>Voli effettuati</th>
                    <th>Ore volate</th>
                    {!partnership.disableSharedFund && <th>Costo orario voli</th>}
                    <th>Quota fissa</th>
                    {partnership.disableSharedFund && <th>Quota manutenzioni</th>}
                    {partnership.disableSharedFund && <th>Spese ore volo</th>}
                    <th>Spese anticipate</th>
                    {partnership.disableSharedFund && <th>Saldo mese</th>}
                    {partnership.disableSharedFund && <th>Mesi precedenti</th>}
                    <th>{partnership.disableSharedFund ? "Saldo totale" : "Totale da versare"}</th>
                  </tr>
                </thead>
                <tbody>
                  {reportData.reports.map((r: any) => (
                    <tr key={r.userId} className="report-row">
                      <td>
                        <strong>{r.fullName}</strong>
                        {r.userId === currentUserId && " (Tu)"}
                      </td>
                      <td data-label="Voli effettuati:">{r.flightsCount == 1 ? "1 volo" : `${r.flightsCount} voli`}</td>
                      <td data-label="Ore volate:">{formatMinutes(r.durationMinutes)}</td>
                      {!partnership.disableSharedFund && (
                        <td data-label="Costo orario voli:">€ {r.flightCost.toFixed(2)}</td>
                      )}
                      <td data-label="Quota fissa:">€ {r.fixedCost.toFixed(2)}</td>
                      {partnership.disableSharedFund && (
                        <td data-label="Quota manutenzioni:">€ {(r.maintenanceShare || 0).toFixed(2)}</td>
                      )}
                      {partnership.disableSharedFund && (
                        <td data-label="Spese ore volo:">€ {(r.hoursExpenseShare || 0).toFixed(2)}</td>
                      )}
                      <td data-label="Spese anticipate:" style={{ color: r.advancedExpense > 0 ? "var(--success)" : "inherit" }}>
                        {r.advancedExpense > 0 ? `- € ${r.advancedExpense.toFixed(2)}` : "-"}
                      </td>
                      {partnership.disableSharedFund && (
                        <td data-label="Saldo mese:">
                          <span style={{ color: r.totalCost < 0 ? "var(--success)" : "inherit" }}>
                            € {r.totalCost.toFixed(2)}
                          </span>
                        </td>
                      )}
                      {partnership.disableSharedFund && (
                        <td data-label="Mesi precedenti:">
                          {r.previousDebt > 0.01 ? (
                            <span style={{ color: "var(--danger, #dc2626)" }}>€ {r.previousDebt.toFixed(2)}</span>
                          ) : r.previousDebt < -0.01 ? (
                            <span style={{ color: "var(--success, #16a34a)" }}>- € {Math.abs(r.previousDebt).toFixed(2)}</span>
                          ) : (
                            "-"
                          )}
                        </td>
                      )}
                      <td className="td-total" data-label={partnership.disableSharedFund ? "Saldo totale:" : "Totale da versare:"}>
                        {partnership.disableSharedFund ? (
                          <strong style={{ fontSize: 18, color: r.totalBalance < -0.01 ? "var(--success)" : r.totalBalance > 0.01 ? "var(--danger)" : "inherit" }}>
                            {r.totalBalance < -0.01 ? `- € ${Math.abs(r.totalBalance).toFixed(2)}` : `€ ${r.totalBalance.toFixed(2)}`}
                          </strong>
                        ) : (
                          <strong style={{ fontSize: 18, color: r.totalCost < 0 ? "var(--success)" : "inherit" }}>
                            € {r.totalCost.toFixed(2)}
                          </strong>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>

            </>
          ) : (
            <div className="error">Errore nel caricamento del rendiconto.</div>
          )}
        </div>
      )}

      {activeTab === "CASSA" && (() => {
        const totalIncome = partnership.transactions.filter((t: any) => t.type === "INCOME").reduce((acc: number, t: any) => acc + t.amount, 0);
        const totalExpense = partnership.transactions.filter((t: any) => t.type === "EXPENSE" || t.type === "MEMBER_EXPENSE" || t.type === "MEMBER_EXPENSE_HOURS").reduce((acc: number, t: any) => acc + t.amount, 0);
        const balance = totalIncome - totalExpense;

        return (
          <div className="card">
            <h2 style={{ marginTop: 0 }}>
              {partnership.disableSharedFund ? "Spese dei Soci" : "Cassa Società"}
            </h2>
            
            {!partnership.disableSharedFund ? (
              <div className="grid grid-3" style={{ marginBottom: 24 }}>
                <div className="card" style={{ background: "var(--bg-secondary)" }}>
                  <div className="muted">Totale Entrate</div>
                  <div className="big-number" style={{ color: "var(--success, #16a34a)" }}>€ {totalIncome.toFixed(2)}</div>
                </div>
                <div className="card" style={{ background: "var(--bg-secondary)" }}>
                  <div className="muted">Totale Uscite</div>
                  <div className="big-number" style={{ color: "var(--danger, #dc2626)" }}>€ {totalExpense.toFixed(2)}</div>
                </div>
                <div className="card" style={{ background: "var(--bg-secondary)", border: balance < 0 ? "2px solid var(--danger)" : "2px solid var(--success)" }}>
                  <div className="muted">Saldo Cassa</div>
                  <div className="big-number">€ {balance.toFixed(2)}</div>
                </div>
              </div>
            ) : null}

            {partnership.disableSharedFund ? (
              <div style={{ marginBottom: 24 }}>
                {isLoadingReport && !reportData ? (
                  <div className="muted">Caricamento in corso...</div>
                ) : (
                  renderSettlement()
                )}
              </div>
            ) : (
              <>
<h3 style={{ marginTop: partnership.disableSharedFund ? 0 : 24 }}>
              Riepilogo Crediti Versati / Anticipati dai Soci
            </h3>
            <div className="grid grid-3" style={{ marginBottom: 24 }}>
              {partnership.members.map((m: any) => {
                const memberVersamenti = partnership.transactions.filter((t: any) => t.userId === m.user?.id && t.type === "INCOME").reduce((acc: number, t: any) => acc + t.amount, 0);
                const memberAnticipi = partnership.transactions.filter((t: any) => t.userId === m.user?.id && (t.type === "MEMBER_EXPENSE" || t.type === "MEMBER_EXPENSE_HOURS")).reduce((acc: number, t: any) => acc + t.amount, 0);
                const totalCredit = memberVersamenti + memberAnticipi;
                return (
                  <div key={m.user?.id} className="card" style={{ padding: 12, background: "var(--bg-secondary)" }}>
                    <div className="muted" style={{ fontSize: 12 }}>{m.user?.fullName || m.user?.email}</div>
                    {partnership.disableSharedFund ? (
                      <div style={{ fontSize: 16, fontWeight: "bold", marginTop: 4, color: memberAnticipi > 0 ? "var(--success)" : "inherit" }}>
                        Totale Anticipato: € {memberAnticipi.toFixed(2)}
                      </div>
                    ) : (
                      <>
                        <div style={{ fontSize: 16, fontWeight: "bold", marginTop: 4, color: totalCredit > 0 ? "var(--success)" : "inherit" }}>
                          Credito Totale: € {totalCredit.toFixed(2)}
                        </div>
                        <div className="muted" style={{ fontSize: 11, marginTop: 4 }}>
                          Ricariche: € {memberVersamenti.toFixed(2)} | Anticipi: € {memberAnticipi.toFixed(2)}
                        </div>
                      </>
                    )}
                  </div>
                );
              })}
            </div>

            </>
            )}

            <div style={{ marginBottom: 24, padding: 16, background: "var(--bg-secondary)", borderRadius: 8 }}>
              <h3 style={{ marginTop: 0 }}>Nuova Transazione</h3>
              <form action={addTransaction.bind(null, partnership.id)} className="row" style={{ gap: 12, alignItems: "end", flexWrap: "wrap" }}>
                <div style={{ flex: "1 1 140px" }}>
                  <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Data</label>
                  <input className="input" type="date" name="date" required defaultValue={formatDateInput(new Date())} style={{ width: "100%", height: "40px" }} />
                </div>
                {partnership.disableSharedFund ? (
                  <>
                    <div style={{ flex: "1 1 180px" }}>
                      <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Tipo</label>
                      <select 
                        className="select" 
                        name="type" 
                        value={newTxType} 
                        onChange={e => setNewTxType(e.target.value)}
                        style={{ width: "100%", height: "40px" }}
                      >
                        <option value="MEMBER_EXPENSE">Anticipo spesa per quota</option>
                        <option value="MEMBER_EXPENSE_HOURS">Anticipo spesa per ore di volo</option>
                        <option value="MEMBER_TRANSFER">Rimborso / Trasferimento tra soci</option>
                      </select>
                    </div>
                    <div style={{ flex: "1 1 160px" }}>
                      <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>
                        {newTxType === "MEMBER_TRANSFER" ? "Inviato da" : "Pagato da"}
                      </label>
                      <select className="select" name="userId" defaultValue={currentUserId} style={{ width: "100%", height: "40px" }}>
                        {partnership.members.map((m: any) => (
                          <option key={m.user.id} value={m.user.id}>
                            {m.user.fullName || m.user.email}
                          </option>
                        ))}
                      </select>
                    </div>
                    {newTxType === "MEMBER_TRANSFER" && (
                      <div style={{ flex: "1 1 160px" }}>
                        <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Ricevuto da</label>
                        <select className="select" name="recipientId" required style={{ width: "100%", height: "40px" }}>
                          <option value="">Seleziona socio...</option>
                          {partnership.members.map((m: any) => (
                            <option key={m.user.id} value={m.user.id}>
                              {m.user.fullName || m.user.email}
                            </option>
                          ))}
                        </select>
                      </div>
                    )}
                  </>
                ) : (
                  <div style={{ flex: "1 1 180px" }}>
                    <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Tipo</label>
                    <select className="select" name="type" style={{ width: "100%", height: "40px" }}>
                      <option value="INCOME">Ricarica / Versamento</option>
                      <option value="MEMBER_EXPENSE">Spesa anticipata (Benzina / Altro)</option>
                      {isAdmin && <option value="EXPENSE">Uscita Cassa Società</option>}
                    </select>
                  </div>
                )}
                <div style={{ flex: "1 1 120px" }}>
                  <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Importo (€)</label>
                  <input className="input" name="amount" type="number" step="0.01" min="0.01" required style={{ width: "100%", height: "40px" }} />
                </div>
                <div style={{ flex: "1 1 100%" }}>
                  <label style={{ display: "block", fontSize: "0.85rem", fontWeight: 600, marginBottom: 4 }}>Descrizione</label>
                  <input className="input" name="description" required placeholder={partnership.disableSharedFund ? (newTxType === "MEMBER_TRANSFER" ? "Es. Rimborso spese hangar..." : "Es. Benzina, Olio...") : "Es. Quota mese corrente..."} style={{ width: "100%", height: "40px" }} />
                </div>
                <div style={{ flex: "1 1 100%", marginTop: 8 }}>
                  <SubmitButton style={{ width: "100%" }}>Aggiungi Transazione</SubmitButton>
                </div>
              </form>
            </div>

            <table className="table transactions-table">
              <thead>
                <tr>
                  <th>Data</th>
                  <th>{partnership.disableSharedFund ? "Socio pagatore" : "Utente / Tipo"}</th>
                  <th>Descrizione</th>
                  {partnership.disableSharedFund ? (
                    <th>Importo spesa</th>
                  ) : (
                    <>
                      <th>Entrata</th>
                      <th>Uscita</th>
                    </>
                  )}
                  {isAdmin && <th>Azioni</th>}
                </tr>
              </thead>
              <tbody>
                {partnership.transactions.map((t: any) => (
                  <tr key={t.id} className="transaction-row">
                    <td>{new Date(t.date).toLocaleDateString("it-IT")}</td>
                    <td>
                      {partnership.disableSharedFund ? (
                        t.type === "MEMBER_TRANSFER" ? (
                          <span style={{ color: "var(--primary)" }}>
                            💸 Trasferimento: <strong>{t.user?.fullName || t.user?.email}</strong> ➔ <strong>{t.recipient?.fullName || t.recipient?.email || "Socio"}</strong>
                          </span>
                        ) : (
                          <span>
                            👤 {t.type === "MEMBER_EXPENSE_HOURS" ? "Anticipo per ore di volo da: " : "Anticipo per quota da: "}
                            <strong>{t.user?.fullName || t.user?.email || "Socio sconosciuto"}</strong>
                          </span>
                        )
                      ) : t.type === "INCOME" ? (
                        <span style={{ color: "var(--success)" }}>Ricarica da: {t.user?.fullName || t.user?.email || "Utente sconosciuto"}</span>
                      ) : t.type === "MEMBER_EXPENSE" ? (
                        <span style={{ color: "var(--warning, #d97706)" }}>Anticipo per quota da: {t.user?.fullName || t.user?.email || "Utente sconosciuto"}</span>
                      ) : t.type === "MEMBER_EXPENSE_HOURS" ? (
                        <span style={{ color: "var(--warning, #d97706)" }}>Anticipo per ore di volo da: {t.user?.fullName || t.user?.email || "Utente sconosciuto"}</span>
                      ) : (
                        <span style={{ color: "var(--danger)" }}>Uscita Cassa Società</span>
                      )}
                    </td>
                    <td>{t.description}</td>
                    {partnership.disableSharedFund ? (
                      <td style={{ fontWeight: 600 }}>€ {t.amount.toFixed(2)}</td>
                    ) : (
                      <>
                        <td>{t.type === "INCOME" ? `€ ${t.amount.toFixed(2)}` : "-"}</td>
                        <td>{t.type === "EXPENSE" || t.type === "MEMBER_EXPENSE" || t.type === "MEMBER_EXPENSE_HOURS" ? `€ ${t.amount.toFixed(2)}` : "-"}</td>
                      </>
                    )}
                    {isAdmin && (
                      <td>
                        <button
                          className="btn secondary"
                          style={{ padding: "4px 8px", fontSize: 12, color: "var(--danger)" }}
                          onClick={() => {
                            if (confirm(`Eliminare la transazione "${t.description}"?`)) {
                              deleteTransaction(partnership.id, t.id);
                            }
                          }}
                        >
                          Elimina
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
                {partnership.transactions.length === 0 && (
                  <tr>
                    <td colSpan={partnership.disableSharedFund ? (isAdmin ? 5 : 4) : (isAdmin ? 6 : 5)} style={{ textAlign: "center", padding: 24 }} className="muted">
                      Nessuna transazione registrata.
                    </td>
                  </tr>
                )}
              </tbody>
            </table>
          </div>
        );
      })()}

      {activeTab === "SETTINGS" && (
        <div className="grid grid-2" style={{ alignItems: "flex-start" }}>
          {/* Colonna Sinistra: Aerei */}
          <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <div className="card">
            <h2 style={{ marginTop: 0 }}>Aerei della Società</h2>
            {partnership.aircrafts.length === 0 ? (
              <div className="muted">Nessun aereo inserito.</div>
            ) : (
              <table className="table aircrafts-table">
                <thead>
                  <tr>
                    <th>Marche</th>
                    <th>Tipo</th>
                    {!partnership.disableSharedFund && <th>Costo orario</th>}
                    {isAdmin && <th>Azioni</th>}
                  </tr>
                </thead>
                <tbody>
                  {partnership.aircrafts.map((a: any) => {
                    const isEditing = editingAircraftId === a.id;
                    return (
                      <React.Fragment key={a.id}>
                        <tr className="aircraft-row">
                          {isEditing ? (
                            <td colSpan={isAdmin ? (partnership.disableSharedFund ? 3 : 4) : (partnership.disableSharedFund ? 2 : 3)} style={{ padding: "16px" }}>
                              <form action={async (fd) => {
                                await updateAircraft(partnership.id, a.id, fd);
                                setEditingAircraftId(null);
                              }} className="grid" style={{ gap: 16, backgroundColor: "var(--bg-card-hover)", borderRadius: "8px", padding: "16px", border: "1px solid var(--border)" }}>
                                <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid var(--border)", paddingBottom: "8px", marginBottom: "4px" }}>
                                  <span style={{ fontWeight: 600, fontSize: "0.95rem" }}>Modifica Aereo: <strong>{a.registration}</strong></span>
                                </div>
                                
                                <div className="grid grid-3" style={{ gap: 16 }}>
                                  <div className="field">
                                    <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Marche</label>
                                    <input className="input" name="registration" defaultValue={a.registration} required />
                                  </div>
                                  <div className="field">
                                    <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Tipo</label>
                                    <input className="input" name="type" defaultValue={a.type} required />
                                  </div>
                                  <div className="field">
                                    <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Ore motore iniziali</label>
                                    <input className="input" name="initialHours" type="number" step="0.1" min="0" defaultValue={a.initialHours} required />
                                  </div>
                                </div>

                                <AircraftFuelFields
                                  defaultBurn={a.fuelBurnLitersPerHour}
                                  defaultPrice={a.fuelPricePerLiter}
                                  defaultTank={a.tankCapacityLiters}
                                  defaultHangar={a.hangarCapacityLiters}
                                  storedHourlyFuelCost={a.hourlyFuelCost}
                                  showHourlyCost={!partnership.disableSharedFund}
                                />

                                {partnership.disableSharedFund ? (
                                  <>
                                    <input type="hidden" name="hourlyMaintCost" value="0" />
                                    <input type="hidden" name="hourlyEngineFund" value="0" />
                                  </>
                                ) : (
                                  <div style={{ marginTop: "8px" }}>
                                    <label style={{ fontWeight: 600, color: "var(--muted)", display: "block", marginBottom: "12px" }}>
                                      Costi per ora di volo dovuti alla società (€/h)
                                    </label>
                                    <div className="grid grid-3" style={{ gap: 16 }}>
                                      <div className="field">
                                        <label style={{ fontSize: "0.8rem", marginBottom: "4px", display: "block" }}>Manutenzione</label>
                                        <input className="input" name="hourlyMaintCost" type="number" step="0.01" min="0" defaultValue={a.hourlyMaintCost} required />
                                      </div>
                                      <div className="field">
                                        <label style={{ fontSize: "0.8rem", marginBottom: "4px", display: "block" }}>Fondo Motore</label>
                                        <input className="input" name="hourlyEngineFund" type="number" step="0.01" min="0" defaultValue={a.hourlyEngineFund} required />
                                      </div>
                                    </div>
                                  </div>
                                )}

                                <div className="row" style={{ justifyContent: "flex-end", gap: 12, marginTop: "8px", borderTop: "1px solid var(--border)", paddingTop: "12px" }}>
                                  <button className="btn secondary" type="button" onClick={() => setEditingAircraftId(null)}>
                                    Annulla
                                  </button>
                                  <SubmitButton>Salva</SubmitButton>
                                </div>
                              </form>
                            </td>
                          ) : (
                            <>
                              <td className="td-registration">
                                <strong>{a.registration}</strong>
                                <div className="muted" style={{ fontSize: "0.8rem", marginTop: 4 }}>
                                  ⏱️ {formatHoursToHHMM(a.totalHours)} ore totali
                                </div>
                              </td>
                              <td className="td-type">{a.type}</td>
                              {!partnership.disableSharedFund && (
                                <td className="td-hourly-cost">€ {(a.hourlyFuelCost + a.hourlyMaintCost + a.hourlyEngineFund).toFixed(2)} / h</td>
                              )}
                              {isAdmin && (
                                <td className="td-actions">
                                  <div className="row" style={{ gap: 8 }}>
                                    <button
                                      className="btn secondary"
                                      style={{ padding: "4px 8px", fontSize: 12 }}
                                      onClick={() => setEditingAircraftId(a.id)}
                                    >
                                      Modifica
                                    </button>
                                    <button
                                      className="btn secondary"
                                      style={{ padding: "4px 8px", fontSize: 12, color: "var(--danger)" }}
                                      onClick={() => {
                                        if (confirm(`Sei sicuro di voler eliminare l'aereo ${a.registration}?`)) {
                                          deleteAircraft(partnership.id, a.id);
                                        }
                                      }}
                                    >
                                      Elimina
                                    </button>
                                  </div>
                                </td>
                              )}
                            </>
                          )}
                        </tr>
                        {!isEditing && (
                          <tr key={`${a.id}-reminders`} className="aircraft-reminders-row">
                            <td colSpan={isAdmin ? (partnership.disableSharedFund ? 3 : 4) : (partnership.disableSharedFund ? 2 : 3)} style={{ padding: "12px 24px 24px 24px", backgroundColor: "var(--bg)", borderTop: "none" }}>
                              <div style={{ display: "flex", flexDirection: "column", gap: 16 }}>
                                <div className="between" style={{ borderBottom: "1px solid var(--border)", paddingBottom: 8, alignItems: "center" }}>
                                  <div style={{ display: "flex", alignItems: "center", gap: 12 }}>
                                    <h4 style={{ margin: 0, fontSize: "0.95rem", color: "var(--primary-strong)" }}>🔔 Scadenze Manutenzione ({a.registration})</h4>
                                  </div>
                                  <span className="muted" style={{ fontSize: "0.85rem" }}>
                                    Stato motore: <strong>{formatHoursToHHMM(a.totalHours)}</strong> (Base: {formatHoursToHHMM(a.initialHours)})
                                  </span>
                                </div>

                                <div style={{ display: "flex", flexDirection: "column", gap: 12 }}>
                                  {(!a.reminders || a.reminders.length === 0) ? (
                                    <div className="muted" style={{ fontSize: "0.85rem", fontStyle: "italic" }}>
                                      Nessuna scadenza configurata per questo velivolo.
                                    </div>
                                  ) : (
                                    a.reminders.map((r: any) => {
                                      let isOverdue = false;
                                      let isWarning = false;
                                      
                                      let hoursText = "";
                                      let dateText = "";
                                      let hoursRemainingNum = Infinity;
                                      let daysRemainingNum = Infinity;
                                      
                                      if (r.hoursInterval !== null && r.hoursInterval !== undefined) {
                                        const hoursInt = Number(r.hoursInterval);
                                        const nextDeadlineHours = Number(r.lastCompletedHours) + hoursInt;
                                        const remainingHours = nextDeadlineHours - a.totalHours;
                                        hoursRemainingNum = remainingHours;
                                        
                                        if (remainingHours <= 0) {
                                          isOverdue = true;
                                          hoursText = `SCADUTO da ${formatHoursToHHMM(Math.abs(remainingHours))} (limite: ${formatHoursToHHMM(nextDeadlineHours)})`;
                                        } else if (remainingHours <= 10) {
                                          isWarning = true;
                                          hoursText = `In scadenza: mancano ${formatHoursToHHMM(remainingHours)} (limite: ${formatHoursToHHMM(nextDeadlineHours)})`;
                                        } else {
                                          hoursText = `Mancano ${formatHoursToHHMM(remainingHours)} (limite: ${formatHoursToHHMM(nextDeadlineHours)})`;
                                        }
                                      }
                                      
                                      if (r.monthsInterval !== null && r.monthsInterval !== undefined && r.lastCompletedDate) {
                                        const monthsInt = Number(r.monthsInterval);
                                        const nextDeadlineDate = new Date(r.lastCompletedDate);
                                        nextDeadlineDate.setMonth(nextDeadlineDate.getMonth() + monthsInt);
                                        
                                        const today = new Date();
                                        const todayStart = new Date(today.getFullYear(), today.getMonth(), today.getDate());
                                        const deadlineStart = new Date(nextDeadlineDate.getFullYear(), nextDeadlineDate.getMonth(), nextDeadlineDate.getDate());
                                        
                                        const remainingDays = Math.ceil((deadlineStart.getTime() - todayStart.getTime()) / (1000 * 60 * 60 * 24));
                                        daysRemainingNum = remainingDays;
                                        
                                        const formattedDate = nextDeadlineDate.toLocaleDateString("it-IT", {
                                          day: "2-digit",
                                          month: "2-digit",
                                          year: "numeric"
                                        });
                                        
                                        if (remainingDays <= 0) {
                                          isOverdue = true;
                                          const absDays = Math.abs(remainingDays);
                                          dateText = `SCADUTO da ${absDays} giorn${absDays === 1 ? 'o' : 'i'} (il ${formattedDate})`;
                                        } else if (remainingDays <= 30) {
                                          isWarning = true;
                                          dateText = `In scadenza: mancano ${remainingDays} giorn${remainingDays === 1 ? 'o' : 'i'} (il ${formattedDate})`;
                                        } else {
                                          dateText = `Mancano ${remainingDays} giorn${remainingDays === 1 ? 'o' : 'i'} (il ${formattedDate})`;
                                        }
                                      }
                                      
                                      let statusColor = "#1f6f5b";
                                      let statusBg = "#ecf5f2";
                                      let statusText = "In regola";
                                      
                                      if (isOverdue) {
                                        statusColor = "var(--danger)";
                                        statusBg = "rgba(180, 35, 24, 0.1)";
                                        statusText = `🚨 SCADUTO!`;
                                      } else if (isWarning) {
                                        statusColor = "#b45309";
                                        statusBg = "#fef3c7";
                                        statusText = `⚠️ In scadenza!`;
                                      } else {
                                        statusText = `✅ In regola`;
                                      }
                                      
                                      let detailStatus = "";
                                      if (hoursText && dateText) {
                                        detailStatus = `${hoursText} oppure (la prima che arriva) ${dateText}`;
                                      } else if (hoursText) {
                                        detailStatus = hoursText;
                                      } else if (dateText) {
                                        detailStatus = dateText;
                                      }

                                      return (
                                        <div key={r.id} style={{ border: "1px solid var(--border)", borderRadius: 12, padding: 12, background: "white" }}>
                                          {editingReminderId === r.id ? (
                                            <form 
                                              action={async (fd) => {
                                                await updateAircraftReminder(partnership.id, r.id, fd);
                                                setEditingReminderId(null);
                                              }} 
                                              onSubmit={(e) => {
                                                const target = e.currentTarget;
                                                const hoursVal = target.hoursInterval.value;
                                                const monthsVal = target.monthsInterval.value;
                                                if (!hoursVal && !monthsVal) {
                                                  e.preventDefault();
                                                  alert("Inserisci almeno una frequenza (ore di volo o temporale).");
                                                }
                                              }}
                                              className="grid" 
                                              style={{ gap: 12, padding: 12, border: "1px solid var(--border)", borderRadius: 8, backgroundColor: "var(--bg)" }}
                                            >
                                              <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>Modifica scadenza: {r.description}</div>
                                              
                                              <div className="grid grid-2" style={{ gap: 12 }}>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Descrizione/Titolo</label>
                                                  <input className="input" name="description" defaultValue={r.description} required style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Note / Istruzioni</label>
                                                  <input className="input" name="notes" defaultValue={r.notes || ""} placeholder="Es. olio 15W50" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                              </div>

                                              <div className="grid grid-4" style={{ gap: 12 }}>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Frequenza (ore di volo)</label>
                                                  <input className="input" name="hoursInterval" type="number" step="1" min="1" defaultValue={r.hoursInterval !== null ? Number(r.hoursInterval) : ""} placeholder="Es. 50" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Frequenza (mesi)</label>
                                                  <input className="input" name="monthsInterval" type="number" step="1" min="1" defaultValue={r.monthsInterval !== null ? r.monthsInterval : ""} placeholder="Es. 12" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Ultimo eseguito a (ore)</label>
                                                  <input className="input" name="lastCompletedHours" type="number" step="0.1" min="0" defaultValue={Number(r.lastCompletedHours)} required style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                                <div className="field">
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Ultimo eseguito il</label>
                                                  <input className="input" name="lastCompletedDate" type="date" defaultValue={r.lastCompletedDate ? formatDateInput(r.lastCompletedDate) : ""} style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                </div>
                                              </div>

                                              {a.reminders.filter((rem: any) => rem.id !== r.id).length > 0 && (
                                                <div style={{ marginTop: 8 }}>
                                                  <label style={{ fontSize: "0.75rem", fontWeight: 600, display: "block", marginBottom: 6, color: "var(--muted)" }}>
                                                    Questa manutenzione ne copre altre? (es. 100h copre 50h)
                                                  </label>
                                                  <div style={{ display: "flex", flexWrap: "wrap", gap: 16, backgroundColor: "white", padding: "8px 12px", borderRadius: 8, border: "1px solid var(--border)" }}>
                                                    {a.reminders.filter((rem: any) => rem.id !== r.id).map((rem: any) => (
                                                      <label key={rem.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.8rem", cursor: "pointer", userSelect: "none" }}>
                                                        <input 
                                                          type="checkbox" 
                                                          name="covers" 
                                                          value={rem.id} 
                                                          defaultChecked={r.covers?.some((c: any) => c.id === rem.id)} 
                                                          onChange={(e) => handleCheckboxChange(e, a.reminders)}
                                                        />
                                                        <span>{rem.description}</span>
                                                      </label>
                                                    ))}
                                                  </div>
                                                </div>
                                              )}

                                              <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                                                <button className="btn secondary" style={{ padding: "4px 8px", fontSize: 11 }} type="button" onClick={() => setEditingReminderId(null)}>
                                                  Annulla
                                                </button>
                                                <SubmitButton style={{ padding: "4px 8px", fontSize: 11 }}>Salva</SubmitButton>
                                              </div>
                                            </form>
                                          ) : (
                                            <>
                                              <div className="between">
                                                <div>
                                                  <div style={{ fontWeight: 600, fontSize: "0.9rem" }}>{r.description}</div>
                                                  <div className="muted" style={{ fontSize: "0.8rem", marginTop: 4 }}>
                                                    {r.hoursInterval !== null && `Ogni ${Number(r.hoursInterval).toFixed(0)}h (Ultima: a ${formatHoursToHHMM(Number(r.lastCompletedHours))})`}
                                                    {r.hoursInterval !== null && r.monthsInterval !== null && ` o `}
                                                    {r.monthsInterval !== null && `Ogni ${r.monthsInterval} mes${r.monthsInterval === 1 ? 'e' : 'i'} (Ultima: il ${r.lastCompletedDate ? new Date(r.lastCompletedDate).toLocaleDateString("it-IT") : 'mai'})`}
                                                  </div>
                                                  {r.notes && (
                                                    <div style={{ fontSize: "0.8rem", color: "var(--muted)", fontStyle: "italic", marginTop: 4 }}>
                                                      Note: {r.notes}
                                                    </div>
                                                  )}
                                                  {r.covers && r.covers.length > 0 && (
                                                    <div style={{ fontSize: "0.8rem", color: "var(--primary-strong)", marginTop: 6, display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
                                                      <span style={{ fontSize: "11px", backgroundColor: "rgba(2, 132, 199, 0.1)", color: "#0284c7", padding: "2px 6px", borderRadius: 4, fontWeight: 500 }}>
                                                        Copre anche:
                                                      </span>
                                                      {r.covers.map((c: any) => (
                                                        <span key={c.id} className="pill" style={{ fontSize: "11px", padding: "2px 6px" }}>
                                                          {c.description}
                                                        </span>
                                                      ))}
                                                    </div>
                                                  )}
                                                  {r.coveredBy && r.coveredBy.length > 0 && (
                                                    <div style={{ fontSize: "0.8rem", color: "var(--muted)", marginTop: 6, display: "flex", gap: 4, flexWrap: "wrap", alignItems: "center" }}>
                                                      <span style={{ fontSize: "11px", backgroundColor: "var(--bg)", color: "var(--text)", padding: "2px 6px", borderRadius: 4, fontWeight: 500 }}>
                                                        Coperto da:
                                                      </span>
                                                      {r.coveredBy.map((c: any) => (
                                                        <span key={c.id} className="pill" style={{ fontSize: "11px", padding: "2px 6px" }}>
                                                          {c.description}
                                                        </span>
                                                      ))}
                                                    </div>
                                                  )}
                                                </div>
                                                <div className="row" style={{ gap: 12 }}>
                                                  <div style={{ display: "flex", flexDirection: "column", alignItems: "flex-end", gap: 4 }}>
                                                    <span style={{ 
                                                      fontSize: "0.8rem", 
                                                      fontWeight: 600, 
                                                      padding: "4px 8px", 
                                                      borderRadius: 8, 
                                                      color: statusColor, 
                                                      backgroundColor: statusBg 
                                                    }}>
                                                      {statusText}
                                                    </span>
                                                    <span style={{ fontSize: "0.75rem", color: "var(--muted)" }}>
                                                      {detailStatus}
                                                    </span>
                                                  </div>
                                                  {isAdmin && (
                                                    <div className="row" style={{ gap: 8 }}>
                                                      <button 
                                                        className="btn secondary" 
                                                        style={{ padding: "4px 8px", fontSize: 11 }}
                                                        type="button"
                                                        onClick={() => setLoggingReminderId(loggingReminderId === r.id ? null : r.id)}
                                                      >
                                                        Registra Esecuzione
                                                      </button>
                                                      <button 
                                                        className="btn secondary" 
                                                        style={{ padding: "4px 8px", fontSize: 11 }}
                                                        type="button"
                                                        onClick={() => setEditingReminderId(editingReminderId === r.id ? null : r.id)}
                                                      >
                                                        Modifica
                                                      </button>
                                                      <form 
                                                        action={deleteAircraftReminder.bind(null, partnership.id, r.id)}
                                                        onSubmit={(e) => {
                                                          if (!confirm("Sei sicuro di voler eliminare questa scadenza?")) {
                                                            e.preventDefault();
                                                          }
                                                        }}
                                                      >
                                                        <button className="btn secondary" style={{ padding: "4px 8px", fontSize: 11, color: "var(--danger)" }} type="submit">
                                                          Elimina
                                                        </button>
                                                      </form>
                                                    </div>
                                                  )}
                                                </div>
                                              </div>

                                              {loggingReminderId === r.id && (
                                                <form action={async (fd) => {
                                                  await logAircraftMaintenance(partnership.id, r.id, fd);
                                                  setLoggingReminderId(null);
                                                }} className="grid" style={{ gap: 8, marginTop: 12, padding: 12, border: "1px solid var(--border)", borderRadius: 8, backgroundColor: "var(--bg)" }}>
                                                  <div style={{ fontWeight: 600, fontSize: "0.8rem" }}>Registra manutenzione effettuata: {r.description}</div>
                                                  <div className={partnership.disableSharedFund ? "grid grid-5" : "grid grid-4"} style={{ gap: 12 }}>
                                                    <div className="field">
                                                      <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Ore aereo all'esecuzione</label>
                                                      <input className="input" name="performedAtHours" type="number" step="0.1" min="0" defaultValue={a.totalHours.toFixed(1)} required style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                    </div>
                                                    <div className="field">
                                                      <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Data esecuzione</label>
                                                      <input className="input" name="date" type="date" defaultValue={formatDateInput(new Date())} required style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                    </div>
                                                    <div className="field">
                                                      <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Costo (€)</label>
                                                      <input className="input" name="cost" type="number" step="0.01" min="0" placeholder="Es. 300" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                    </div>
                                                    {partnership.disableSharedFund && (
                                                      <div className="field">
                                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Chi ha pagato?</label>
                                                        <select className="input" name="payerId" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }}>
                                                          <option value="SHARED">Tutti in divisione</option>
                                                          {partnership.members.map((m: any) => (
                                                            <option key={m.userId} value={m.userId}>
                                                              {m.user.fullName || m.user.email}
                                                            </option>
                                                          ))}
                                                        </select>
                                                      </div>
                                                    )}
                                                    <div className="field">
                                                      <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Note / Intervento</label>
                                                      <input className="input" name="notes" placeholder="Es. olio 15W50" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                                    </div>
                                                  </div>
                                                  <div className="row" style={{ justifyContent: "flex-end", gap: 8, marginTop: 4 }}>
                                                    <button className="btn secondary" style={{ padding: "4px 8px", fontSize: 11 }} type="button" onClick={() => setLoggingReminderId(null)}>
                                                      Annulla
                                                    </button>
                                                    <SubmitButton style={{ padding: "4px 8px", fontSize: 11 }}>Salva</SubmitButton>
                                                  </div>
                                                </form>
                                              )}
                                            </>
                                          )}
                                        </div>
                                      );
                                    })
                                  )}
                                </div>

                                {isAdmin && (
                                  <form action={addRecommendedReminders.bind(null, partnership.id, a.id)} onSubmit={(e) => {
                                    if (!confirm("Caricare le scadenze consigliate Rotax (gomme, 50h, 100h, 200h, 600h, 1200h, TBO)?")) {
                                      e.preventDefault();
                                    }
                                  }}>
                                    <SubmitButton className="btn secondary" style={{ padding: "4px 8px", fontSize: 11, display: "flex", alignItems: "center", gap: 4 }}>
                                      ⚙️ Aggiungi consigliate da Rotax
                                    </SubmitButton>
                                  </form>
                                )}

                                {isAdmin && (
                                  <form 
                                    action={addAircraftReminder.bind(null, partnership.id, a.id)} 
                                    onSubmit={(e) => {
                                      const target = e.currentTarget;
                                      const hoursVal = target.hoursInterval.value;
                                      const monthsVal = target.monthsInterval.value;
                                      if (!hoursVal && !monthsVal) {
                                        e.preventDefault();
                                        alert("Inserisci almeno una frequenza (ore di volo o temporale).");
                                      }
                                    }}
                                    className="grid" 
                                    style={{ gap: 12, padding: 12, border: "1px dashed var(--border)", borderRadius: 12, background: "white" }}
                                  >
                                    <div style={{ fontWeight: 600, fontSize: "0.85rem" }}>➕ Nuova scadenza manutenzione</div>
                                    <div className="grid grid-2" style={{ gap: 12 }}>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Descrizione/Titolo</label>
                                        <input className="input" name="description" placeholder="Es. Cambio Olio (50h)" required style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Note / Istruzioni</label>
                                        <input className="input" name="notes" placeholder="Dettagli aggiuntivi" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                    </div>
                                    <div className="grid grid-4" style={{ gap: 12 }}>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Frequenza (ore di volo)</label>
                                        <input className="input" name="hoursInterval" type="number" step="1" min="1" placeholder="Es. 50" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Frequenza (mesi)</label>
                                        <input className="input" name="monthsInterval" type="number" step="1" min="1" placeholder="Es. 12" style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Ultimo eseguito a (ore)</label>
                                        <input className="input" name="lastCompletedHours" type="number" step="0.1" min="0" placeholder={`Opzionale (default: ${formatHoursToHHMM(a.totalHours)})`} style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                      <div className="field">
                                        <label style={{ fontSize: "0.75rem", fontWeight: 500 }}>Ultimo eseguito il</label>
                                        <input className="input" name="lastCompletedDate" type="date" defaultValue={formatDateInput(new Date())} style={{ padding: "6px 8px", borderRadius: 8, fontSize: "0.85rem" }} />
                                      </div>
                                    </div>

                                    {a.reminders && a.reminders.length > 0 && (
                                      <div style={{ marginTop: 8 }}>
                                        <label style={{ fontSize: "0.75rem", fontWeight: 600, display: "block", marginBottom: 6, color: "var(--muted)" }}>
                                          Questa manutenzione ne copre altre?
                                        </label>
                                        <div style={{ display: "flex", flexWrap: "wrap", gap: 16, backgroundColor: "var(--bg)", padding: "8px 12px", borderRadius: 8, border: "1px solid var(--border)" }}>
                                          {a.reminders.map((rem: any) => (
                                            <label key={rem.id} style={{ display: "flex", alignItems: "center", gap: 8, fontSize: "0.8rem", cursor: "pointer", userSelect: "none" }}>
                                              <input 
                                                type="checkbox" 
                                                name="covers" 
                                                value={rem.id} 
                                                onChange={(e) => handleCheckboxChange(e, a.reminders)}
                                              />
                                              <span>{rem.description}</span>
                                            </label>
                                          ))}
                                        </div>
                                      </div>
                                    )}

                                    <div className="row" style={{ justifyContent: "flex-end" }}>
                                      <SubmitButton style={{ padding: "6px 12px", fontSize: 12 }}>Aggiungi scadenza</SubmitButton>
                                    </div>
                                  </form>
                                )}

                                {a.maintenanceLogs && a.maintenanceLogs.length > 0 && (
                                  <div style={{ marginTop: 8 }}>
                                    <div style={{ fontWeight: 600, fontSize: "0.85rem", color: "var(--muted)", borderBottom: "1px solid var(--border)", paddingBottom: 4, marginBottom: 8 }}>
                                      📜 Registro manutenzioni eseguite
                                    </div>
                                    <div style={{ overflowX: "auto" }}>
                                      <table className="table" style={{ fontSize: "0.8rem", width: "100%" }}>
                                        <thead>
                                          <tr>
                                            <th>Intervento</th>
                                            <th>Costo</th>
                                            <th>Note e Ripartizione</th>
                                            {isAdmin && <th>Azioni</th>}
                                          </tr>
                                        </thead>
                                        <tbody>
                                          {a.maintenanceLogs.map((log: any) => {
                                            const split = partnership.disableSharedFund ? getMaintenanceSplit(log, a, partnershipFlights, partnership.members) : null;
                                            return (
                                              <tr key={log.id}>
                                                <td>
                                                  <strong>{log.description}</strong>
                                                  <div style={{ fontSize: "0.72rem", color: "var(--muted)", marginTop: 4 }}>
                                                    {new Date(log.date).toLocaleDateString("it-IT")} · a {formatHoursToHHMM(log.performedAtHours)}
                                                  </div>
                                                </td>
                                                <td style={{ fontWeight: 600 }}>
                                                  {log.cost ? `€ ${log.cost.toFixed(2)}` : "—"}
                                                  {log.cost && partnership.disableSharedFund && (() => {
                                                    const payer = partnership.members.find((m: any) => m.userId === log.payerId);
                                                    const payerName = payer ? (payer.user.fullName || payer.user.email) : "Tutti in divisione";
                                                    return (
                                                      <div style={{ fontSize: "0.7rem", color: "var(--muted)", fontWeight: 400, marginTop: 2 }}>
                                                        Pagato da: {payerName}
                                                      </div>
                                                    );
                                                  })()}
                                                </td>
                                                <td>
                                                  <div>{log.notes || "—"}</div>
                                                  {split && (
                                                    <div style={{ marginTop: 6, padding: "8px 10px", background: "rgba(37, 99, 235, 0.04)", borderRadius: 8, fontSize: "0.75rem", border: "1px solid rgba(37, 99, 235, 0.1)", maxWidth: "280px" }}>
                                                      <div style={{ fontWeight: 600, color: "var(--primary-strong)", marginBottom: 6 }}>
                                                        Ripartizione ({formatHoursToHHMM(split.prevHours)} ➔ {formatHoursToHHMM(split.logHours)}):
                                                      </div>
                                                      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                                        {split.shares.map((sh: any) => (
                                                          <div key={sh.userId} style={{ display: "flex", justifyContent: "space-between", gap: 8 }}>
                                                            <span style={{ fontWeight: 500 }}>{sh.name}</span>
                                                            <span style={{ color: "var(--muted)" }}>
                                                              € {sh.amount.toFixed(2)} {sh.minutes > 0 ? `(${formatHoursToHHMM(sh.hours)})` : " (no ore)"}
                                                            </span>
                                                          </div>
                                                        ))}
                                                      </div>
                                                    </div>
                                                  )}
                                                </td>
                                                {isAdmin && (
                                                  <td>
                                                    <form 
                                                      action={deleteMaintenanceLog.bind(null, partnership.id, log.id)}
                                                      onSubmit={(e) => {
                                                        if (!confirm("Sei sicuro di voler eliminare questa registrazione storica?")) {
                                                          e.preventDefault();
                                                        }
                                                      }}
                                                    >
                                                      <button className="btn secondary" style={{ padding: "2px 6px", fontSize: 10, color: "var(--danger)" }} type="submit">
                                                        Elimina
                                                      </button>
                                                    </form>
                                                  </td>
                                                )}
                                              </tr>
                                            );
                                          })}
                                        </tbody>
                                      </table>
                                    </div>
                                  </div>
                                )}

                                 {/* 📄 Documentazione */}
                                 <div style={{ marginTop: 16, borderTop: "1px solid var(--border)", paddingTop: 16 }}>
                                   <div style={{ fontWeight: 600, fontSize: "0.95rem", color: "var(--primary-strong)", marginBottom: 12, display: "flex", alignItems: "center", gap: 8 }}>
                                     <span>📄 Documentazione {a.registration}</span>
                                   </div>

                                   {(!a.documents || a.documents.length === 0) ? (
                                     <div className="muted" style={{ fontSize: "0.85rem", fontStyle: "italic", marginBottom: 12 }}>
                                       Ancora nessun documento caricato per questo aereo.
                                     </div>
                                   ) : (
                                     <div style={{ display: "flex", flexDirection: "column", gap: 8, marginBottom: 16 }}>
                                       {a.documents.map((doc: any) => (
                                         <div key={doc.id} className="between" style={{ padding: "8px 12px", background: "white", border: "1px solid var(--border)", borderRadius: 8, alignItems: "center" }}>
                                           <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
                                             <span style={{ fontSize: "1.1rem" }}>📄</span>
                                             <div style={{ display: "flex", flexDirection: "column" }}>
                                               <a 
                                                 href={`/api/documents/${doc.id}`} 
                                                 target="_blank" 
                                                 rel="noopener noreferrer"
                                                 style={{ fontWeight: 600, fontSize: "0.85rem", color: "var(--primary-strong)", textDecoration: "none" }}
                                                 onMouseEnter={(e) => e.currentTarget.style.textDecoration = "underline"}
                                                 onMouseLeave={(e) => e.currentTarget.style.textDecoration = "none"}
                                               >
                                                 {doc.name}
                                               </a>
                                               <span className="muted" style={{ fontSize: "0.75rem", marginTop: 2 }}>
                                                 {formatBytes(doc.size)} · Caricato il {new Date(doc.createdAt).toLocaleDateString("it-IT")}
                                               </span>
                                             </div>
                                           </div>
                                           {isAdmin && (
                                             <form 
                                               action={deleteAircraftDocument.bind(null, partnership.id, doc.id)}
                                               onSubmit={(e) => {
                                                 if (!confirm(`Sei sicuro di voler eliminare il documento "${doc.name}"?`)) {
                                                   e.preventDefault();
                                                 }
                                               }}
                                             >
                                               <button className="btn secondary" style={{ padding: "4px 8px", fontSize: 11, color: "var(--danger)" }} type="submit">
                                                 Elimina
                                               </button>
                                             </form>
                                           )}
                                         </div>
                                       ))}
                                     </div>
                                   )}

                                   {isAdmin && (
                                     <form 
                                       action={uploadAircraftDocument.bind(null, partnership.id, a.id)}
                                       className="row" 
                                       style={{ gap: 12, alignItems: "flex-end", flexWrap: "wrap", background: "white", padding: 12, borderRadius: 8, border: "1px dashed var(--border)" }}
                                     >
                                       <div className="field" style={{ flex: 1, minWidth: 200, margin: 0 }}>
                                         <label style={{ fontSize: "0.75rem", fontWeight: 500, display: "block", marginBottom: 6 }}>
                                           Carica un nuovo documento (PDF, immagini, etc.)
                                         </label>
                                         <input 
                                           className="input" 
                                           name="file" 
                                           type="file" 
                                           required 
                                           style={{ padding: "4px 8px", borderRadius: 8, fontSize: "0.85rem", border: "1px solid var(--border)", width: "100%", height: "auto" }} 
                                         />
                                       </div>
                                       <SubmitButton style={{ padding: "8px 16px", borderRadius: 8, fontSize: "0.85rem", height: 38 }}>
                                         Carica
                                       </SubmitButton>
                                     </form>
                                   )}
                                 </div>
                              </div>
                            </td>
                          </tr>
                        )}
                      </React.Fragment>
                    );
                  })}
                </tbody>
              </table>
            )}

            {isAdmin && (
              <div style={{ marginTop: 24, paddingTop: 24, borderTop: "1px solid var(--border)" }}>
                <h3 style={{ marginTop: 0 }}>Aggiungi aereo</h3>
                <form action={addAircraft.bind(null, partnership.id)} className="grid">
                  <div className="grid grid-3">
                    <div className="field">
                      <label>Marche</label>
                      <input className="input" name="registration" required placeholder="Es. I-4150" />
                    </div>
                    <div className="field">
                      <label>Tipo</label>
                      <input className="input" name="type" required placeholder="Es. P92" />
                    </div>
                    <div className="field">
                      <label>Ore motore iniziali</label>
                      <input className="input" name="initialHours" type="number" step="0.1" min="0" defaultValue="0" required />
                    </div>
                  </div>
                  <AircraftFuelFields showHourlyCost={!partnership.disableSharedFund} />
                  {partnership.disableSharedFund ? (
                    <>
                      <input type="hidden" name="hourlyMaintCost" value="0" />
                      <input type="hidden" name="hourlyEngineFund" value="0" />
                    </>
                  ) : (
                    <div className="grid grid-3">
                      <label style={{ fontWeight: 600, color: "var(--muted)", display: "block", marginTop: "12px" }}>
                        Costi per ora di volo dovuti alla società (€/h)
                      </label>
                      <div className="field">
                        <label>Manutenzione (€/h)</label>
                        <input className="input" name="hourlyMaintCost" type="number" step="0.01" min="0" required />
                      </div>
                      <div className="field">
                        <label>Fondo motore (€/h)</label>
                        <input className="input" name="hourlyEngineFund" type="number" step="0.01" min="0" required />
                      </div>
                    </div>
                  )}
                  <div style={{ marginTop: 8, marginBottom: 16, display: "flex", alignItems: "center", gap: 8 }}>
                    <input type="checkbox" name="addRecommended" id="addRecommended" style={{ width: "auto", cursor: "pointer" }} />
                    <label htmlFor="addRecommended" style={{ fontSize: "0.85rem", fontWeight: 500, cursor: "pointer", userSelect: "none", color: "var(--text)" }}>
                      Pre-popola con le scadenze consigliate Rotax (gomme, 50h, 100h, 200h, 600h, 1200h, TBO)
                    </label>
                  </div>
                  <SubmitButton>Aggiungi aereo</SubmitButton>
                </form>
              </div>
            )}
            </div>
          </div>

          {/* Colonna Destra: Costi Fissi e Altro */}
          <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
            <div className="card">
            <h2 style={{ marginTop: 0 }}>Costi Fissi</h2>
            {partnership.fixedCosts.length === 0 ? (
              <div className="muted">Nessun costo fisso inserito.</div>
            ) : (
              <table className="table fixed-costs-table">
                <thead>
                  <tr>
                    <th>Descrizione</th>
                    <th>Importo</th>
                    {isAdmin && <th>Azioni</th>}
                  </tr>
                </thead>
                <tbody>
                  {partnership.fixedCosts.map((c: any) => {
                    const isEditing = editingFixedCostId === c.id;
                    return (
                      <tr key={c.id} className="fixed-cost-row">
                        {isEditing ? (
                          <td colSpan={isAdmin ? 3 : 2} style={{ padding: "16px" }}>
                            <form action={async (fd) => {
                              await updateFixedCost(partnership.id, c.id, fd);
                              setEditingFixedCostId(null);
                            }} className="grid" style={{ gap: 16, backgroundColor: "var(--bg-card-hover)", borderRadius: "8px", padding: "16px", border: "1px solid var(--border)" }}>
                              <div style={{ display: "flex", justifyContent: "space-between", alignItems: "center", borderBottom: "1px solid var(--border)", paddingBottom: "8px", marginBottom: "4px" }}>
                                <span style={{ fontWeight: 600, fontSize: "0.95rem" }}>Modifica Costo Fisso: <strong>{c.description}</strong></span>
                              </div>
                              
                              <div className="grid grid-2" style={{ gap: 16 }}>
                                <div className="field">
                                  <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Descrizione</label>
                                  <input className="input" name="description" defaultValue={c.description} required />
                                </div>
                                <div className="field">
                                  <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Periodicità</label>
                                  <select className="select" name="period" value={editingFixedCostPeriod} onChange={(e) => {
                                      setEditingFixedCostPeriod(e.target.value);
                                      if (e.target.value !== "ONE_OFF") {
                                        setEditingFixedCostYear(new Date().getFullYear().toString());
                                      }
                                    }}>
                                    <option value="MONTHLY">Mensile</option>
                                    <option value="YEARLY_PRORATED">Annuale diviso per mese</option>
                                    <option value="YEARLY_ONCE">Annuale ogni 12 mesi</option>
                                    <option value="ONE_OFF">Una tantum</option>
                                  </select>
                                </div>
                              </div>

                              {(editingFixedCostPeriod === "YEARLY_ONCE" || editingFixedCostPeriod === "ONE_OFF") && (
                                <div className="grid grid-2" style={{ gap: 16 }}>
                                  <div className="field">
                                    <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Mese di addebito</label>
                                    <select className="select" name="billingMonth" defaultValue={c.billingMonth || 1}>
                                      <option value="1">Gennaio</option>
                                      <option value="2">Febbraio</option>
                                      <option value="3">Marzo</option>
                                      <option value="4">Aprile</option>
                                      <option value="5">Maggio</option>
                                      <option value="6">Giugno</option>
                                      <option value="7">Luglio</option>
                                      <option value="8">Agosto</option>
                                      <option value="9">Settembre</option>
                                      <option value="10">Ottobre</option>
                                      <option value="11">Novembre</option>
                                      <option value="12">Dicembre</option>
                                    </select>
                                  </div>
                                  {editingFixedCostPeriod === "ONE_OFF" && (
                                    <div className="field">
                                      <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Anno di addebito</label>
                                      <input className="input" name="billingYear" type="number" min="2020" max="2100" defaultValue={c.billingYear || new Date().getFullYear()} required />
                                    </div>
                                  )}
                                </div>
                              )}

                              <div className="field" style={{ maxWidth: "250px" }}>
                                <label style={{ fontWeight: 500, fontSize: "0.85rem", marginBottom: "4px", display: "block" }}>Importo (€)</label>
                                <input className="input" name="amount" type="number" step="0.01" min="0" defaultValue={c.amount} required />
                              </div>

                              <div className="row" style={{ justifyContent: "flex-end", gap: 12, marginTop: "8px", borderTop: "1px solid var(--border)", paddingTop: "12px" }}>
                                <button className="btn secondary" type="button" onClick={() => setEditingFixedCostId(null)}>
                                  Annulla
                                </button>
                                <SubmitButton>Salva</SubmitButton>
                              </div>
                            </form>
                          </td>
                        ) : (
                          <>
                            <td>{c.description}</td>
                            <td>
                              {c.period === "MONTHLY" && <span>€ {c.amount.toFixed(2)}/mese</span>}
                              {(c.period === "YEARLY" || c.period === "YEARLY_PRORATED") && (
                                <span>€ {(c.amount / 12).toFixed(2)} /mese <span className="muted" style={{ fontSize: 12 }}>(da € {c.amount.toFixed(2)}/anno)</span></span>
                              )}
                              {c.period === "YEARLY_ONCE" && <>
                                <span>€ {c.amount.toFixed(2)} /anno</span><br />
                                <span className="muted" style={{ fontSize: 12 }}>(ogni {formatMonth(c.billingMonth)})</span>
                              </>}
                              {c.period === "ONE_OFF" && <>
                                <span>€ {c.amount.toFixed(2)}</span><br />
                                <span className="muted" style={{ fontSize: 12 }}>(Singolo, addebitato a {c.billingMonth}/{c.billingYear})</span>
                              </>}
                            </td>
                            {isAdmin && (
                              <td>
                                <div className="row" style={{ gap: 8 }}>
                                  <button
                                    className="btn secondary"
                                    style={{ padding: "4px 8px", fontSize: 12 }}
                                    onClick={() => {
                                      setEditingFixedCostId(c.id);
                                      setEditingFixedCostPeriod(c.period === "YEARLY" ? "YEARLY_PRORATED" : c.period);
                                    }}
                                  >
                                    Modifica
                                  </button>
                                  <button
                                    className="btn secondary"
                                    style={{ padding: "4px 8px", fontSize: 12, color: "var(--danger)" }}
                                    onClick={() => {
                                      if (confirm(`Sei sicuro di voler eliminare il costo fisso "${c.description}"?`)) {
                                        deleteFixedCost(partnership.id, c.id);
                                      }
                                    }}
                                  >
                                    Elimina
                                  </button>
                                </div>
                              </td>
                            )}
                          </>
                        )}
                      </tr>
                    );
                  })}
                </tbody>
                <tfoot>
                  <tr style={{ background: "var(--bg-secondary)", fontWeight: "bold" }}>
                    <td>Rata annuale</td>
                    <td>
                      € {partnership.fixedCosts.reduce((acc: number, c: any) => {
                        if (c.period === 'YEARLY_ONCE') return acc + Number(c.amount);
                        return acc;
                      }, 0).toFixed(2)}
                      <div className="muted" style={{ fontSize: 11, fontWeight: "normal", marginTop: 4 }}>(non include le rate mensili fisse)</div>
                    </td>
                    {isAdmin && <td></td>}
                  </tr>
                  <tr style={{ background: "var(--bg-secondary)", fontWeight: "bold" }}>
                    <td>Rata mensile</td>
                    <td>
                      € {partnership.fixedCosts.reduce((acc: number, c: any) => {
                        if (c.period === 'MONTHLY') return acc + Number(c.amount);
                        if (c.period === 'YEARLY' || c.period === 'YEARLY_PRORATED') return acc + (Number(c.amount) / 12);
                        return acc; // YEARLY_ONCE not included in the standard monthly running total preview
                      }, 0).toFixed(2)}
                      <div className="muted" style={{ fontSize: 11, fontWeight: "normal", marginTop: 4 }}>(non include le rate annuali fisse)</div>
                    </td>
                    {isAdmin && <td></td>}
                  </tr>
                </tfoot>
              </table>
            )}

            {isAdmin && (
              <div className="flex-wrap-mobile" style={{ marginTop: 16, display: "flex", gap: 8, alignItems: "center", justifyContent: "flex-end" }}>
                <span className="muted" style={{ fontSize: 13 }}>Arrotonda mensile a:</span>
                <input
                  type="number"
                  step="0.01"
                  className="input"
                  style={{ width: 100, padding: "4px 8px" }}
                  placeholder="Es. 270"
                  value={roundingTarget}
                  onChange={(e) => setRoundingTarget(e.target.value)}
                />
                <button
                  className="btn secondary"
                  style={{ padding: "4px 12px", fontSize: 13 }}
                  onClick={async () => {
                    const currentTotal = partnership.fixedCosts.reduce((acc: number, c: any) => {
                      if (c.period === 'MONTHLY') return acc + Number(c.amount);
                      if (c.period === 'YEARLY' || c.period === 'YEARLY_PRORATED') return acc + (Number(c.amount) / 12);
                      return acc; // YEARLY_ONCE not included in the standard monthly running total preview
                    }, 0);
                    const target = parseFloat(roundingTarget);
                    if (isNaN(target) || target <= currentTotal) {
                      alert("Inserisci un importo superiore al totale attuale.");
                      return;
                    }
                    const diff = target - currentTotal;
                    const fd = new FormData();
                    fd.append("description", "Arrotondamento");
                    fd.append("amount", diff.toFixed(2));
                    fd.append("period", "MONTHLY");
                    await addFixedCost(partnership.id, fd);
                    setRoundingTarget("");
                  }}
                >
                  Aggiungi
                </button>
              </div>
            )}

            {isAdmin && (
              <div style={{ marginTop: 24, paddingTop: 24, borderTop: "1px solid var(--border)" }}>
                <h3 style={{ marginTop: 0 }}>Aggiungi costo fisso</h3>
                <form action={async (fd) => {
                  const form = document.getElementById("add-fixed-cost-form") as HTMLFormElement;
                  await addFixedCost(partnership.id, fd);
                  form?.reset();
                  setNewFixedCostPeriod("MONTHLY");
                }} id="add-fixed-cost-form" className="grid">
                  <div className="field">
                    <label>Descrizione</label>
                    <input className="input" name="description" required placeholder="Es. Affitto Hangar" />
                  </div>
                  <div className="grid grid-2">
                    <div className="field">
                      <label>Periodicità</label>
                      <select className="select" name="period" value={newFixedCostPeriod} onChange={(e) => setNewFixedCostPeriod(e.target.value)}>
                        <option value="MONTHLY">Mensile</option>
                        <option value="YEARLY_PRORATED">Annuale diviso per mese</option>
                        <option value="YEARLY_ONCE">Annuale ogni 12 mesi</option>
                        <option value="ONE_OFF">Una tantum</option>
                      </select>
                    </div>
                    {newFixedCostPeriod === "YEARLY_ONCE" && (
                      <div className="field">
                        <label>Mese di addebito</label>
                        <select className="select" name="billingMonth">
                          <option value="1">Gennaio</option>
                          <option value="2">Febbraio</option>
                          <option value="3">Marzo</option>
                          <option value="4">Aprile</option>
                          <option value="5">Maggio</option>
                          <option value="6">Giugno</option>
                          <option value="7">Luglio</option>
                          <option value="8">Agosto</option>
                          <option value="9">Settembre</option>
                          <option value="10">Ottobre</option>
                          <option value="11">Novembre</option>
                          <option value="12">Dicembre</option>
                        </select>
                      </div>
                    )}
{newFixedCostPeriod === "ONE_OFF" && (
  <div className="grid grid-2">
    <div className="field">
      <label>Mese di addebito</label>
      <select className="select" name="billingMonth">
        <option value="1">Gennaio</option>
        <option value="2">Febbraio</option>
        <option value="3">Marzo</option>
        <option value="4">Aprile</option>
        <option value="5">Maggio</option>
        <option value="6">Giugno</option>
        <option value="7">Luglio</option>
        <option value="8">Agosto</option>
        <option value="9">Settembre</option>
        <option value="10">Ottobre</option>
        <option value="11">Novembre</option>
        <option value="12">Dicembre</option>
      </select>
    </div>
    <div className="field">
      <label>Anno di addebito</label>
      <input className="input" name="billingYear" type="number" min="2000" placeholder="2024" required />
    </div>
  </div>
)}
                    <div className="field">
                      <label>Importo (€)</label>
                      <input className="input" name="amount" type="number" step="0.01" min="0" required />
                    </div>
                  </div>
                  <SubmitButton>Aggiungi costo fisso</SubmitButton>
                </form>
              </div>
            )}
          </div>


            {/* Impostazioni Generali (solo Admin) */}
            {isAdmin && (
              <div className="card">
            <h2 style={{ marginTop: 0, marginBottom: 8 }}>Impostazioni Società</h2>
            <p className="muted" style={{ fontSize: "0.9rem", marginTop: 0, marginBottom: 16 }}>
              Modifica i dettagli principali della tua società di volo.
            </p>

            <form action={async (fd) => {
              await updatePartnershipSettings(partnership.id, fd);
            }} className="grid" style={{ gap: 16 }}>
              <div className="field">
                <label htmlFor="name" style={{ fontSize: "0.85rem" }}>Nome della Società</label>
                <input
                  className="input"
                  id="name"
                  name="name"
                  required
                  defaultValue={partnership.name}
                  placeholder="Es. Aero Club Milano"
                />
              </div>

              <div className="field" style={{ display: "flex", alignItems: "center", gap: 10, marginTop: 4 }}>
                <input
                  type="checkbox"
                  id="disableSharedFund"
                  name="disableSharedFund"
                  defaultChecked={partnership.disableSharedFund}
                  style={{ width: 18, height: 18, cursor: "pointer" }}
                />
                <label htmlFor="disableSharedFund" style={{ fontSize: "0.9rem", cursor: "pointer", fontWeight: 500 }}>
                  Disattiva cassa di società (gestione spese diretta tra i soci)
                </label>
              </div>
              <p className="muted" style={{ fontSize: "0.8rem", marginTop: -8, marginLeft: 28, lineHeight: 1.4 }}>
                Se spuntato, il saldo della cassa comune verrà nascosto e il rendiconto mensile calcolerà i trasferimenti diretti necessari tra i soci per pareggiare le spese sostenute.
              </p>

              <SubmitButton style={{ marginTop: 4 }}>
                Salva modifiche
              </SubmitButton>
            </form>
          </div>


            )}

            <div style={{ display: "flex", flexDirection: "column", gap: 24 }}>
          <div className="card">
            <h2 style={{ marginTop: 0 }}>Elenco Soci</h2>
            <table className="table members-table">
              <thead>
                <tr>
                  <th>Socio</th>
                  <th>Ruolo</th>
                  {isAdmin && <th style={{ textAlign: "right" }}>Azioni</th>}
                </tr>
              </thead>
              <tbody>
                {partnership.members.map((m: any) => (
                  <tr key={m.id}>
                    <td>
                      <div style={{ fontWeight: 600, color: "var(--text)" }}>
                        {m.user.fullName || "Utente senza nome"} {m.user.id === currentUserId ? " (Tu)" : ""}
                      </div>
                      <div className="muted" style={{ fontSize: "0.85rem", marginTop: 2 }}>
                        {m.user.email}
                      </div>
                    </td>
                    <td>{m.role === "ADMIN" ? "Amministratore" : "Socio"}</td>
                    {isAdmin && (
                      <td style={{ textAlign: "right" }}>
                        {m.user.id !== currentUserId && (
                          <button
                            className="btn secondary"
                            style={{ padding: "4px 8px", fontSize: 12, color: "var(--danger)" }}
                            onClick={() => {
                              if (confirm(`Sei sicuro di voler rimuovere l'utente ${m.user.email}?`)) {
                                removeMember(partnership.id, m.userId);
                              }
                            }}
                          >
                            Rimuovi
                          </button>
                        )}
                      </td>
                    )}
                  </tr>
                ))}
                {partnership.invitations && partnership.invitations.map((inv: any) => (
                  <tr key={inv.id} style={{ opacity: 0.75 }}>
                    <td>
                      <div style={{ fontWeight: 600, color: "var(--muted)", fontStyle: "italic" }}>
                        Invito in attesa
                      </div>
                      <div className="muted" style={{ fontSize: "0.85rem", marginTop: 2 }}>
                        {inv.email}
                      </div>
                    </td>
                    <td>Socio (in attesa)</td>
                    {isAdmin && (
                      <td style={{ textAlign: "right" }}>
                        <button
                          className="btn secondary"
                          style={{ padding: "4px 8px", fontSize: 12, color: "var(--danger)" }}
                          onClick={async () => {
                            if (confirm(`Sei sicuro di voler annullare l'invito per ${inv.email}?`)) {
                              await cancelInvitation(partnership.id, inv.id);
                            }
                          }}
                        >
                          Annulla
                        </button>
                      </td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          {isAdmin && (
            <div className="card">
              <h2 style={{ marginTop: 0 }}>Aggiungi Socio</h2>
              <p className="muted">Se l'utente non è registrato, riceverà un invito email per creare un account.</p>
              <form action={addMember.bind(null, partnership.id)} className="grid">
                <div className="field">
                  <label>Email utente</label>
                  <input className="input" type="email" name="email" required placeholder="email@esempio.it" />
                </div>
                <SubmitButton>Aggiungi alla società</SubmitButton>
              </form>
            </div>
          )}
            </div>

            {/* Zona Pericolo (solo Admin) */}
            {isAdmin && (
              <div className="card" style={{ borderColor: "var(--danger)" }}>
            <div
              style={{
                background: "rgba(239, 68, 68, 0.05)",
                border: "1px solid var(--danger)",
                color: "var(--danger)",
                padding: "12px 16px",
                borderRadius: 12,
                fontSize: "0.9rem",
                marginBottom: 20,
                lineHeight: 1.5,
              }}
            >
              <strong>Attenzione:</strong> L'eliminazione della società è un'azione irreversibile.
              Verranno eliminati permanentemente tutti i dati della società inclusi:
              <ul style={{ margin: "8px 0 0 20px", padding: 0 }}>
                <li>L'associazione dei soci (non i loro account)</li>
                <li>Tutti gli aerei registrati per questa società</li>
                <li>Tutti i costi fissi e i relativi report</li>
                <li>Tutte le transazioni di cassa della società</li>
              </ul>
              I voli registrati dai singoli soci rimarranno nel loro registro personale,
              ma non faranno più riferimento a questa società.
            </div>

            <button
              type="button"
              className="btn"
              style={{ background: "var(--danger)", borderColor: "var(--danger)", color: "white" }}
              onClick={async () => {
                const confirm1 = confirm("Sei sicuro di voler eliminare definitivamente questa società?");
                if (!confirm1) return;

                const confirm2 = confirm("Questa azione NON può essere annullata. Confermi l'eliminazione?");
                if (!confirm2) return;

                await deletePartnership(partnership.id);
              }}
            >
              Elimina società
            </button>
          </div>

            )}
          </div>
        </div>
      )}
    </div>
  );
}
