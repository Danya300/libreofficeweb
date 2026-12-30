export const MODULES = {
  writer: {
    title: "Writer",
    subtitle: "Тексты и документы",
    extensions: ["odt", "ott", "docx", "doc", "rtf", "txt", "fodt"],
  },
  calc: {
    title: "Calc",
    subtitle: "Таблицы",
    extensions: ["ods", "ots", "xlsx", "xls", "csv", "fods"],
  },
  impress: {
    title: "Impress",
    subtitle: "Презентации",
    extensions: ["odp", "otp", "pptx", "ppt", "fodp"],
  },
  draw: {
    title: "Draw",
    subtitle: "Рисунки и схемы",
    extensions: [
      "odg",
      "otg",
      "svg",
      "png",
      "jpg",
      "jpeg",
      "gif",
      "webp",
      "pdf",
      "fodg",
    ],
  },
  math: {
    title: "Math",
    subtitle: "Формулы",
    extensions: ["odf", "otf", "sxm", "mml"],
  },
  base: {
    title: "Base",
    subtitle: "Базы данных",
    extensions: ["odb", "mdb", "accdb"],
  },
} as const;

export type ModuleId = keyof typeof MODULES;

export function isModuleId(value: unknown): value is ModuleId {
  return typeof value === "string" && Object.hasOwn(MODULES, value);
}

export function moduleForFile(name: string): ModuleId {
  const dot = name.lastIndexOf(".");
  const ext = dot >= 0 ? name.slice(dot + 1).toLowerCase() : "";
  for (const [id, spec] of Object.entries(MODULES) as [
    ModuleId,
    (typeof MODULES)[ModuleId],
  ][]) {
    if ((spec.extensions as readonly string[]).includes(ext)) return id;
  }
  return "writer";
}
