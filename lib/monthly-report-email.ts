import { eur, minutesToHoursMinutes } from "@/lib/utils";

function escapeHtml(value: string) {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function buildMonthlyReportEmail(args: {
  monthName: string;
  partnershipName: string;
  fixedCostPerMember: number;
  fixedCostTotal: number;
  flightCost: number;
  totalCost: number;
  durationMinutes: number;
  aircraftDetails: { registration: string, durationMinutes: number, cost: number, workshopMinutes?: number }[];
  memberCount: number;
  advancedExpense?: number;
  disableSharedFund?: boolean;
  maintenanceShare?: number;
  hoursExpenseShare?: number;
  localBalance?: number;
  previousDebt?: number;
  totalBalance?: number;
  isAdmin?: boolean;
  hasOrametriMismatch?: boolean;
}) {
  const { monthName, partnershipName, fixedCostPerMember, fixedCostTotal, flightCost, totalCost, durationMinutes, aircraftDetails, memberCount, advancedExpense = 0, disableSharedFund = false, maintenanceShare = 0, hoursExpenseShare = 0, localBalance = 0, previousDebt = 0, totalBalance = 0, isAdmin = false, hasOrametriMismatch = false } = args;

  const subject = `Rendiconto Mensile ${partnershipName} - ${monthName}`;

  const aircraftText = aircraftDetails.map(a => 
    `- ${a.registration}: ${minutesToHoursMinutes(a.durationMinutes)} voli${a.workshopMinutes ? ` (di cui ${minutesToHoursMinutes(a.workshopMinutes)} officina)` : ""}, costo ${eur(a.cost)}`
  ).join("\n");

  let text = `
Rendiconto Mensile: ${partnershipName}
Mese: ${monthName}

${disableSharedFund 
  ? `La cassa comune è disattivata. Ecco il tuo saldo per questo mese:
- Saldo mese corrente: ${localBalance >= 0 ? `A debito: ${eur(localBalance)}` : `A credito: ${eur(Math.abs(localBalance))}`}
${previousDebt !== 0 ? `- Saldo mesi precedenti (non regolato): ${previousDebt >= 0 ? `A debito: ${eur(previousDebt)}` : `A credito: ${eur(Math.abs(previousDebt))}`}\n` : ""}- Saldo totale da regolare: ${totalBalance >= 0 ? `A debito: ${eur(totalBalance)}` : `A credito: ${eur(Math.abs(totalBalance))}`}`
  : `Ecco il riepilogo delle spese da versare per questo mese:\n\nTotale da versare: ${eur(totalCost)}`
}

Dettagli:
- Quota fissa mensile: ${eur(fixedCostPerMember)} (Totale società: ${eur(fixedCostTotal)} diviso per ${memberCount} soci)
- Costo totale voli: ${eur(flightCost)} per ${minutesToHoursMinutes(durationMinutes)} ore di volo
${disableSharedFund && maintenanceShare > 0 ? `- Quota manutenzioni addebitata: ${eur(maintenanceShare)}\n` : ""}
${disableSharedFund && hoursExpenseShare > 0 ? `- Quota spese ore volo addebitata: ${eur(hoursExpenseShare)}\n` : ""}
${advancedExpense > 0 ? `- Spese anticipate pagate da te: -${eur(advancedExpense)}\n` : ""}
Voli per aereo:
${aircraftText}
  `.trim();

  if (isAdmin && hasOrametriMismatch) {
    text += `\n\n⚠️ ATTENZIONE DISALLINEAMENTO ORAMETRI: Sono stati rilevati dei disallineamenti tra gli orametri dei voli della società. Si prega di accedere alla sezione Logbook Voli della società per controllare ed eventualmente correggere i voli evidenziati in rosso.`;
  }

  const aircraftHtml = aircraftDetails.map(a => `
    <div style="margin-top: 10px; font-size: 14px; color: #17324d;">
      <span style="font-weight: 700;">${escapeHtml(a.registration)}:</span>
      ${escapeHtml(minutesToHoursMinutes(a.durationMinutes))} ore${a.workshopMinutes ? ` (di cui ${escapeHtml(minutesToHoursMinutes(a.workshopMinutes))} officina)` : ""} <span style="opacity: 0.6;"> · </span> ${escapeHtml(eur(a.cost))}
    </div>
  `).join("");

  const html = `
    <div style="margin: 0; padding: 32px 16px; background: #edf3f8; font-family: Inter, 'Segoe UI', Arial, sans-serif; color: #17324d;">
      <div style="max-width: 760px; margin: 0 auto;">
        
        <div style="margin: 0 0 24px; padding: 22px; border-radius: 24px; background: linear-gradient(135deg, #17324d 0%, #244a70 100%); color: #ffffff;">
          <div style="font-size: 13px; letter-spacing: 0.08em; text-transform: uppercase; opacity: 0.78; margin-bottom: 10px;">
            Rendiconto Mensile
          </div>
          <div style="font-size: 30px; line-height: 1.1; font-weight: 800; margin-bottom: 10px;">
            ${escapeHtml(partnershipName)}
          </div>
          <div style="font-size: 15px; line-height: 1.6; opacity: 0.92;">
            Riepilogo delle spese per <strong>${escapeHtml(monthName)}</strong>
          </div>
        </div>

        <div style="background: #ffffff; border: 1px solid #dbe5f0; border-radius: 28px; padding: 24px;">
          
          <div style="text-align: center; margin-bottom: 32px; padding: 24px; border-radius: 16px; background: #f8fafc;">
            <div style="font-size: 14px; color: #4c5f76; margin-bottom: 8px;">
              ${disableSharedFund 
                ? (totalBalance >= 0 ? "Saldo totale a debito (da dare ai soci)" : "Saldo totale a credito (da ricevere dai soci)") 
                : "Totale da versare"}
            </div>
            <div style="font-size: 36px; font-weight: 800; color: ${disableSharedFund && totalBalance < 0 ? "#16a34a" : "#17324d"};">
              ${escapeHtml(eur(disableSharedFund ? Math.abs(totalBalance) : totalCost))}
            </div>
          </div>

          ${disableSharedFund && previousDebt !== 0 ? `
            <div style="margin: 0 0 28px; padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px; background: #f8fafc;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 8px;">
                <tr>
                  <td valign="top" style="padding-right: 12px; color: #4c5f76;">Saldo mese corrente</td>
                  <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: #17324d;">${eur(localBalance)}</strong></td>
                </tr>
              </table>
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse;">
                <tr>
                  <td valign="top" style="padding-right: 12px; color: #4c5f76;">Saldo mesi precedenti (non regolato)</td>
                  <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: ${previousDebt > 0 ? "#dc2626" : "#16a34a"};">${previousDebt > 0 ? "" : "-"}${eur(Math.abs(previousDebt))}</strong></td>
                </tr>
              </table>
            </div>
          ` : ""}

          ${isAdmin && hasOrametriMismatch ? `
            <div style="margin: 0 0 28px; padding: 16px; border: 1px solid #dc2626; border-radius: 16px; background: #fef2f2; color: #991b1b;">
              <div style="font-weight: 800; font-size: 16px; margin-bottom: 6px; display: flex; align-items: center; gap: 8px;">
                ⚠️ Attenzione Disallineamento Orametri
              </div>
              <div style="font-size: 14px; line-height: 1.5; color: #7f1d1d;">
                Sono stati rilevati dei disallineamenti tra gli orametri di voli consecutivi della società. 
                Si prega di accedere alla sezione <strong>Logbook Voli</strong> della società per controllare e correggere i voli evidenziati in rosso.
              </div>
            </div>
          ` : ""}

          <div style="margin: 0 0 28px;">
            <div style="font-size: 18px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Dettaglio Costi Fissi</div>
            <div style="padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px;">
              <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 8px;">
                <tr>
                  <td valign="top" style="padding-right: 12px; color: #4c5f76;">Quota fissa mensile</td>
                  <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: #17324d;">${escapeHtml(eur(fixedCostPerMember))}</strong></td>
                </tr>
              </table>
              <div style="font-size: 13px; color: #5b718c;">
                Il totale mensile dei costi fissi della società (${escapeHtml(eur(fixedCostTotal))}) è stato diviso in parti uguali tra i ${memberCount} soci.
              </div>
            </div>
          </div>

            <div style="margin: 0 0 28px;">
              <div style="font-size: 18px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Dettaglio Voli</div>
              <div style="padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px;">
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 12px; border-bottom: 1px solid #edf3f8;">
                  <tr>
                    <td valign="top" style="padding: 0 12px 12px 0; color: #4c5f76;">Ore volate totali</td>
                    <td valign="top" align="right" style="padding-bottom: 12px; white-space: nowrap;"><strong style="color: #17324d;">${escapeHtml(minutesToHoursMinutes(durationMinutes))}</strong></td>
                  </tr>
                </table>
                <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 12px; border-bottom: 1px solid #edf3f8;">
                  <tr>
                    <td valign="top" style="padding: 0 12px 12px 0; color: #4c5f76;">Costo totale voli</td>
                    <td valign="top" align="right" style="padding-bottom: 12px; white-space: nowrap;"><strong style="color: #17324d;">${escapeHtml(eur(flightCost))}</strong></td>
                  </tr>
                </table>
                
                <div style="margin-top: 16px;">
                  <div style="font-size: 13px; text-transform: uppercase; letter-spacing: 0.05em; color: #5b718c; margin-bottom: 8px;">Dettaglio per aeromobile</div>
                  ${aircraftHtml || '<div style="font-size: 14px; color: #4c5f76;">Nessun volo registrato.</div>'}
                </div>
              </div>
            </div>

            ${disableSharedFund && maintenanceShare > 0 ? `
              <div style="margin: 0 0 28px;">
                <div style="font-size: 18px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Dettaglio Costi Manutenzioni</div>
                <div style="padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 8px;">
                    <tr>
                      <td valign="top" style="padding-right: 12px; color: #4c5f76;">Quota manutenzioni addebitata</td>
                      <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: #17324d;">${escapeHtml(eur(maintenanceShare))}</strong></td>
                    </tr>
                  </table>
                  <div style="font-size: 13px; color: #5b718c;">
                    I costi delle manutenzioni eseguite in questo mese sono stati ripartiti in proporzione alle ore volate da ciascun socio dall'ultima manutenzione.
                  </div>
                </div>
              </div>
            ` : ""}

            ${disableSharedFund && hoursExpenseShare > 0 ? `
              <div style="margin: 0 0 28px;">
                <div style="font-size: 18px; font-weight: 800; color: #17324d; margin: 0 0 14px;">Dettaglio Quota Spese Ore Volo</div>
                <div style="padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse; margin-bottom: 8px;">
                    <tr>
                      <td valign="top" style="padding-right: 12px; color: #4c5f76;">Quota spese ore volo addebitata</td>
                      <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: #17324d;">${escapeHtml(eur(hoursExpenseShare))}</strong></td>
                    </tr>
                  </table>
                  <div style="font-size: 13px; color: #5b718c;">
                    I costi di tipo "anticipo spese per ore di volo" di questo mese sono stati ripartiti in proporzione alle ore di volo effettuate da ciascun socio in questo mese.
                  </div>
                </div>
              </div>
            ` : ""}

            ${advancedExpense > 0 ? `
              <div style="margin: 0 0 28px;">
                <div style="padding: 16px; border: 1px solid #dbe5f0; border-radius: 16px; background: #fdfefc;">
                  <table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="width: 100%; border-collapse: collapse;">
                    <tr>
                      <td valign="top" style="padding-right: 12px; color: #4c5f76;">Spese anticipate da te (Benzina / Altro)</td>
                      <td valign="top" align="right" style="white-space: nowrap;"><strong style="color: #16a34a;">-${escapeHtml(eur(advancedExpense))}</strong></td>
                    </tr>
                  </table>
                  <div style="font-size: 13px; color: #5b718c; margin-top: 4px;">
                    ${disableSharedFund 
                      ? "L'importo anticipato personalmente è stato scalato dal tuo saldo di questo mese." 
                      : "L'importo anticipato personalmente è stato scalato dal totale da versare di questo mese."}
                  </div>
                </div>
              </div>
            ` : ""}

        </div>
      </div>
    </div>
  `;

  return { subject, text, html };
}
