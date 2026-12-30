import { describe, expect, test } from "bun:test";
import { isSafeExistingName, sanitizeFileName } from "../src/files";
import { isModuleId, moduleForFile } from "../src/modules";

describe("sanitizeFileName", () => {
  test("strips path and control characters", () => {
    expect(sanitizeFileName("C:\\fakepath\\Отчёт 2026.docx")).toBe(
      "Отчёт 2026.docx",
    );
    expect(sanitizeFileName("../../evil\u0000.odt")).toBe("evil_.odt");
    expect(sanitizeFileName("bad\nname\t.txt")).toBe("bad_name_.txt");
  });

  test("falls back for empty or dot-only names", () => {
    expect(sanitizeFileName("")).toBe("document");
    expect(sanitizeFileName("..")).toBe("document");
    expect(sanitizeFileName("folder/")).toBe("document");
    expect(sanitizeFileName("name. . ")).toBe("name");
  });

  test("caps very long names", () => {
    expect(sanitizeFileName("a".repeat(500)).length).toBe(200);
  });

  test("keeps the extension when truncating long names", () => {
    const long = sanitizeFileName(`${"a".repeat(500)}.docx`);
    expect(long.length).toBe(200);
    expect(long.endsWith(".docx")).toBe(true);
  });
});

describe("isSafeExistingName", () => {
  test("rejects traversal and separators", () => {
    expect(isSafeExistingName("report.odt")).toBe(true);
    expect(isSafeExistingName("../report.odt")).toBe(false);
    expect(isSafeExistingName("sub/report.odt")).toBe(false);
    expect(isSafeExistingName("sub\\report.odt")).toBe(false);
    expect(isSafeExistingName("")).toBe(false);
    expect(isSafeExistingName("..")).toBe(false);
  });
});

describe("modules", () => {
  test("recognises all six modules", () => {
    for (const id of ["writer", "calc", "impress", "draw", "math", "base"]) {
      expect(isModuleId(id)).toBe(true);
    }
    expect(isModuleId("constructor")).toBe(false);
    expect(isModuleId("unknown")).toBe(false);
  });

  test("maps extensions to modules", () => {
    expect(moduleForFile("doc.docx")).toBe("writer");
    expect(moduleForFile("sheet.XLSX")).toBe("calc");
    expect(moduleForFile("slides.pptx")).toBe("impress");
    expect(moduleForFile("drawing.svg")).toBe("draw");
    expect(moduleForFile("formula.odf")).toBe("math");
    expect(moduleForFile("data.odb")).toBe("base");
    expect(moduleForFile("README")).toBe("writer");
  });
});
