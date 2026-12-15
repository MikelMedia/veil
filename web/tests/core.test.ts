import JSZip from "jszip";
import * as XLSX from "xlsx";
import { describe, expect, it } from "vitest";
import { AuditLog } from "../src/core/audit";
import { buildWordDocxBlob, processFileLocally } from "../src/core/documents";
import { VeilEngine } from "../src/core/engine";

describe("Veil Web 100% Client-Side Privacy Core", () => {
  it("masks CPA Excel (PR/US) with 0 leaks while preserving accounting figures", async () => {
    const wb = XLSX.utils.book_new();
    wb.Props = { Author: "Lcdo. Carlos CPA", Company: "Firma Contable PR" };
    const ws = XLSX.utils.aoa_to_sheet([
      ["Nombre Completo", "Seguro Social", "EIN", "Estado Civil", "Dependientes", "Dirección Residencial", "Teléfono", "Correo", "Cuenta Bancaria", "Ruta Bancaria", "Salario Bruto", "Año Fiscal"],
      ["María González Ortiz", "584-22-9183", "66-1234567", "Casada", "Sofía González Ortiz", "Urb. Villa Fontana Calle 4, Carolina, PR", "(787) 642-8819", "maria@ejemplo-pr.org", "01928374651", "021502011", 65400, 2025],
    ]);
    XLSX.utils.book_append_sheet(wb, ws, "Nomina_PR");
    const arr = XLSX.write(wb, { type: "array", bookType: "xlsx" }) as ArrayBuffer;

    const engine = new VeilEngine("cpa");
    const doc = await processFileLocally(engine, arr, "nomina_2025.xlsx");

    for (const secret of ["María González Ortiz", "584-22-9183", "66-1234567", "Sofía González Ortiz", "Villa Fontana", "642-8819", "maria@ejemplo-pr.org", "01928374651", "021502011"]) {
      expect(doc.redacted_text).not.toContain(secret);
    }
    expect(doc.redacted_text).toContain("65400");
    expect(doc.redacted_text).toContain("2025");
    expect(doc.audit.guard_leaks_remaining).toBe(0);
    expect(doc.audit.metadata_stripped).toContain("xlsx.Author");

    const reh = engine.rehydrate(doc.redacted_text);
    expect(reh.text).toContain("María González Ortiz");
    expect(reh.text).toContain("584-22-9183");
  });

  it("masks PR Hacienda SURI IDs, masked SSNs (***-**-9571), ZIP+4, and custom name variants", () => {
    const engine = new VeilEngine("max");
    engine.addCustomTerm("Mikel Martinez", "name");
    const sample =
      "PLANILLA PROCESADA POR EL DEPARTAMENTO DE HACIENDA 1805138208-01\n" +
      "MIKEL MARTÍNEZ ***-**-9571\n" +
      "Referencia: Martínez, Mikel (mikel)\n" +
      "Urb. El Señorial Calle 5 #12, SAN JUAN PR 00926-0000\n" +
      "Total: $14,250.00";
    const { text } = engine.redactWithCounts(sample);
    for (const secret of ["1805138208-01", "***-**-9571", "9571", "00926-0000", "Mikel", "MIKEL", "mikel", "Martinez", "MARTÍNEZ", "Martínez", "El Señorial"]) {
      expect(text).not.toContain(secret);
    }
    expect(text).toContain("$14,250.00");
  });

  it("masks Legal PR Word (.docx) while preserving citations & stripping metadata", async () => {
    const zip = new JSZip();
    zip.file(
      "docProps/core.xml",
      `<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" xmlns:dc="http://purl.org/dc/elements/1.1/"><dc:creator>Lcda. Ana Abogada</dc:creator></cp:coreProperties>`,
    );
    zip.file(
      "word/document.xml",
      `<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>` +
        `<w:p><w:r><w:t>CIVIL NÚM.: SJ2025CV01234</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Demandante: Carmen Morales Vega</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Catastro: 063-012-345-12-001</w:t></w:r></w:p>` +
        `<w:p><w:r><w:t>Conforme a la Regla 1.6, Regla 1.19 y 31 L.P.R.A. § 5141 reclama $45,000.00.</w:t></w:r></w:p>` +
        `</w:body></w:document>`,
    );
    const buf = await zip.generateAsync({ type: "arraybuffer" });

    const engine = new VeilEngine("legal");
    const doc = await processFileLocally(engine, buf, "demanda_pr.docx");

    for (const secret of ["SJ2025CV01234", "Carmen Morales Vega", "063-012-345-12-001"]) {
      expect(doc.redacted_text).not.toContain(secret);
    }
    expect(doc.redacted_text).toContain("Regla 1.6");
    expect(doc.redacted_text).toContain("Regla 1.19");
    expect(doc.redacted_text).toContain("31 L.P.R.A. § 5141");
    expect(doc.redacted_text).toContain("$45,000.00");
    expect(doc.audit.metadata_stripped).toContain("docx.creator");

    // Audit certificate contains zero PII
    const log = new AuditLog("test_sid", "legal", engine.profile.frameworks);
    log.documents.push(doc.audit);
    expect(log.toHtml()).not.toContain("Carmen Morales Vega");
    expect(log.toJson()).not.toContain("SJ2025CV01234");

    // Client-side Word export generates valid zip/docx
    const outDocx = await buildWordDocxBlob("Memo Restaurado", engine.rehydrate(doc.redacted_text).text);
    expect(outDocx.size).toBeGreaterThan(200);
  });
});
