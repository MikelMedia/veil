import { describe, expect, it } from "vitest";
import { VeilEngine } from "../../web/src/core/engine";
import { detectSiteAdapter } from "../src/adapters";

describe("Veil by Mikel Media — Chrome Extension", () => {
  it("detects ChatGPT, Claude, Gemini, Westlaw, Thomson Reuters CoCounsel, Lexis, Harvey, Microjuris, Copilot, and Perplexity", () => {
    expect(detectSiteAdapter("chatgpt.com").id).toBe("chatgpt");
    expect(detectSiteAdapter("claude.ai").id).toBe("claude");
    expect(detectSiteAdapter("gemini.google.com").id).toBe("gemini");
    expect(detectSiteAdapter("1.next.westlaw.com").id).toBe("westlaw");
    expect(detectSiteAdapter("next.westlaw.com").id).toBe("westlaw");
    expect(detectSiteAdapter("us.practicallaw.com").id).toBe("westlaw");
    expect(detectSiteAdapter("cocounsel.thomsonreuters.com").id).toBe("thomson");
    expect(detectSiteAdapter("accounting.cocounsel.thomsonreuters.com").id).toBe("thomson");
    expect(detectSiteAdapter("app.casetext.com").id).toBe("thomson");
    expect(detectSiteAdapter("plus.lexis.com").id).toBe("legal_ai");
    expect(detectSiteAdapter("app.harvey.ai").id).toBe("legal_ai");
    expect(detectSiteAdapter("pr.microjuris.com").id).toBe("legal_ai");
    expect(detectSiteAdapter("copilot.microsoft.com").id).toBe("copilot");
    expect(detectSiteAdapter("www.perplexity.ai").id).toBe("perplexity");
  });

  it("redacts sensitive client prompt before sending and rehydrates AI response locally", () => {
    const engine = new VeilEngine("max");
    engine.addCustomTerm("Mikel Martínez", "name");

    const prompt =
      "Revisa la planilla de MIKEL MARTINEZ, SSN 584-22-9183, confirmación Hacienda 1805138208-01, salario $82,500.00.";
    const res = engine.redactWithCounts(prompt);
    const guarded = engine.guardEnforce(res.text);

    expect(guarded.leaksRemaining).toBe(0);
    expect(guarded.text).not.toContain("MIKEL");
    expect(guarded.text).not.toContain("584-22-9183");
    expect(guarded.text).not.toContain("1805138208-01");
    expect(guarded.text).toContain("$82,500.00");

    // Simulate AI echoing the exact pseudonym tokens back
    const aiReply = `Resumen para ${guarded.text}`;
    const restored = engine.rehydrate(aiReply);
    expect(restored.count).toBeGreaterThanOrEqual(3);
    expect(restored.text).toContain("584-22-9183");
    expect(restored.text).toContain("1805138208-01");
    expect(restored.text).toContain("$82,500.00");
  });
});
