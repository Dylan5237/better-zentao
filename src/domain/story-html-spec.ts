import { z } from "zod";
import { BztError } from "../core/errors.ts";
import { htmlFragments } from "./html-fragments.ts";

const roleValue = z.string().regex(/^[\p{L}\p{M}\p{N}_.@+-]+$/u);
const storyRoleTagSchema = z
  .strictObject({
    maintainer: roleValue.optional(),
    receiver: roleValue.optional(),
    intake: roleValue.optional(),
  })
  .refine((tag) => Object.values(tag).some((value) => value !== undefined));

export type StoryRoleTag = Readonly<z.output<typeof storyRoleTagSchema>>;
export type StoryRoleTagFormat = "comment" | "visible";

export interface StorySpecTemplate {
  readonly background: readonly string[];
  readonly scope: readonly string[];
  readonly design?: readonly string[];
  readonly source?: readonly string[];
}

// 只识别 HTML 注释或独立的微标签文本，跳过属性、代码示例和非正文元素。
const commentRoleTag = /^<!--\s*bzt:v1\s+([\s\S]*?)\s*-->$/u;
const visibleRoleTag = /^\s*\[bzt:v1\s+([^[\]\r\n<>]*)\]\s*$/u;

interface RoleTagOccurrence {
  readonly format: StoryRoleTagFormat;
  readonly fields: string;
  readonly start: number;
  readonly end: number;
}

function findRoleTags(spec: string): RoleTagOccurrence[] {
  const tags: RoleTagOccurrence[] = [];
  for (const match of spec.matchAll(htmlFragments)) {
    const text = match[0];
    const start = match.index;
    const end = start + text.length;
    const comment = commentRoleTag.exec(text)?.[1];
    if (comment !== undefined) {
      tags.push({ format: "comment", fields: comment, start, end });
      continue;
    }
    const fallback = match.groups?.footer ?? (end === spec.length ? text : "");
    const visible = visibleRoleTag.exec(fallback)?.[1];
    if (visible !== undefined) {
      tags.push({ format: "visible", fields: visible, start, end });
    }
  }
  return tags;
}

function parseFields(fields: string): StoryRoleTag | undefined {
  const values = new Map<string, string>();
  for (const field of fields.split(";")) {
    const [key = "", value, extra] = field
      .split("=")
      .map((part) => part.trim());
    if (value === undefined || extra !== undefined || values.has(key)) return;
    values.set(key, value);
  }
  return storyRoleTagSchema.safeParse(Object.fromEntries(values)).data;
}

// docs/04 §2。只使用最后一条有效注释，注释缺失时使用最后一条有效微标签。
export function parseStoryRoleTag(spec: string): StoryRoleTag | undefined {
  let comment: StoryRoleTag | undefined;
  let visible: StoryRoleTag | undefined;
  for (const tag of findRoleTags(spec)) {
    const roles = parseFields(tag.fields);
    if (roles === undefined) continue;
    if (tag.format === "comment") comment = roles;
    else visible = roles;
  }
  return comment ?? visible;
}

function renderRoleTag(tag: StoryRoleTag, format: StoryRoleTagFormat): string {
  const parsed = storyRoleTagSchema.safeParse(tag);
  if (!parsed.success)
    throw new BztError("INVALID_INPUT", "需求角色标签不合法。");
  const fields = Object.entries(parsed.data)
    .filter(([, value]) => value !== undefined)
    .map(([role, value]) => `${role}=${value}`)
    .join(";");
  const text = `bzt:v1 ${fields}`;
  return format === "comment"
    ? `<!-- ${text} -->`
    : `<p style="color:#999;font-size:12px">[${text}]</p>`;
}

export function replaceStoryRoleTag(
  spec: string,
  tag: StoryRoleTag,
  format: StoryRoleTagFormat = "comment",
): string {
  const parts: string[] = [];
  let position = 0;
  for (const { start, end } of findRoleTags(spec)) {
    parts.push(spec.slice(position, start));
    position = end;
  }
  parts.push(spec.slice(position));
  const body = parts.join("").trimEnd();
  return [body, renderRoleTag(tag, format)].filter(Boolean).join("\n");
}

function escapeText(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("[", "&#91;");
}

function renderSection(
  heading: string,
  lines: readonly string[],
  structure: "paragraphs" | "list",
): string {
  const content = lines
    .flatMap((line) => line.split(/\r\n?|\n/u))
    .map((line) => line.trim())
    .filter(Boolean)
    .map(escapeText);
  if (content.length === 0) return "";
  const elements =
    structure === "paragraphs"
      ? content.map((line) => `<p>${line}</p>`)
      : ["<ul>", ...content.map((line) => `<li>${line}</li>`), "</ul>"];
  return [`<h3>${heading}</h3>`, ...elements].join("\n");
}

// docs/03 N03、docs/06 Q14。业务文字逐行转成 HTML 文本，不参与元数据解释。
export function buildStoryHtmlSpec(
  template: StorySpecTemplate,
  tag?: StoryRoleTag,
  format: StoryRoleTagFormat = "comment",
): string {
  const scope = renderSection("本次实现范围", template.scope, "list");
  if (!scope)
    throw new BztError("MISSING_REQUIRED", "本次实现范围不能为空。", {
      missing: ["scope"],
    });
  return [
    renderSection("背景与问题", template.background, "paragraphs"),
    scope,
    renderSection("设计文档", template.design ?? [], "list"),
    renderSection("来源", template.source ?? [], "list"),
    tag === undefined ? "" : renderRoleTag(tag, format),
  ]
    .filter(Boolean)
    .join("\n");
}

export interface StoryHtmlSpecPatch {
  readonly background?: string | undefined;
  readonly scope?: string | undefined;
  readonly notInScope?: string | undefined;
  readonly designRef?:
    | {
        readonly doc: string;
        readonly section: string;
        readonly version?: string | undefined;
      }
    | null
    | undefined;
}

const headings = ["背景与问题", "本次实现范围", "设计文档"] as const;
const exclusion = "不做 / 已实现：";

function sectionAnchors(spec: string) {
  return [...spec.matchAll(htmlFragments)].flatMap((match, index, tokens) => {
    const level = /^<h([1-6])(?:\s|>)/iu.exec(match[0])?.[1];
    if (!level) return [];
    const closing = tokens[index + 2];
    if (closing?.[0].toLowerCase() !== `</h${level}>`)
      return [
        { start: match.index, heading: undefined, bodyStart: match.index },
      ];
    return [
      {
        start: match.index,
        heading: tokens[index + 1]?.[0].trim(),
        bodyStart: closing.index + closing[0].length,
      },
    ];
  });
}

/** Patch N03 sections without parsing or rewriting unrelated HTML or existing role tags. */
export function updateStoryHtmlSpec(
  existingSpec: string,
  patch: StoryHtmlSpecPatch,
): string {
  const tags = findRoleTags(existingSpec);
  const anchors = sectionAnchors(existingSpec);
  let tail = existingSpec.length;
  for (const tag of [...tags].reverse()) {
    if (existingSpec.slice(tag.end, tail).trim() !== "") break;
    tail = tag.start;
  }
  const scopes = anchors.filter(({ heading }) => heading === headings[1]);
  const scope = scopes[0];
  const scopeEnd =
    scope === undefined
      ? tail
      : (anchors.find(({ start }) => start > scope.start)?.start ?? tail);
  const previousScope =
    scope === undefined ? "" : existingSpec.slice(scope.bodyStart, scopeEnd);
  const originalExclusions = [
    ...previousScope.matchAll(/<li>不做 \/ 已实现：[^<]*<\/li>/gu),
  ];
  const scopeUpdate =
    patch.scope !== undefined || patch.notInScope !== undefined;
  if (
    scopeUpdate &&
    (scopes.length > 1 || (patch.scope === undefined && !previousScope.trim()))
  )
    throw new BztError(
      "RULE_VIOLATION",
      "无法唯一定位本次实现范围，请补充明确范围。",
    );

  let scopeContent: string | undefined;
  if (patch.scope !== undefined) {
    const rendered = renderSection(headings[1], [patch.scope], "list");
    if (!rendered)
      throw new BztError("MISSING_REQUIRED", "本次实现范围不能为空。", {
        missing: ["scope"],
      });
    const excluded =
      patch.notInScope === undefined
        ? originalExclusions.map(([line]) => line)
        : exclusionItems(patch.notInScope);
    scopeContent = rendered.replace("</ul>", () =>
      [...excluded, "</ul>"].join("\n"),
    );
  } else if (patch.notInScope !== undefined) {
    const excluded = exclusionItems(patch.notInScope).join("\n");
    const body = previousScope.replaceAll(
      /<li>不做 \/ 已实现：[^<]*<\/li>/gu,
      "",
    );
    const insertion = body.lastIndexOf("</ul>");
    const updated =
      insertion < 0
        ? body + (excluded ? `\n<ul>${excluded}</ul>\n` : "")
        : body.slice(0, insertion) + excluded + body.slice(insertion);
    scopeContent =
      existingSpec.slice(scope?.start, scope?.bodyStart) + updated.trimEnd();
  }
  const ref = patch.designRef;
  const edits = [
    patch.background === undefined
      ? undefined
      : renderSection(headings[0], [patch.background], "paragraphs"),
    scopeContent,
    ref === undefined
      ? undefined
      : renderSection(
          headings[2],
          ref === null
            ? []
            : [
                ref.doc,
                `章节：${ref.section}`,
                ...(ref.version ? [`版本：${ref.version}`] : []),
              ],
          "list",
        ),
  ];
  const changes: { start: number; end: number; content: string }[] = [];
  for (const [index, heading] of headings.entries()) {
    const content = edits[index];
    if (content === undefined) continue;
    const matches = anchors.filter((anchor) => anchor.heading === heading);
    if (matches.length > 1)
      throw new BztError(
        "RULE_VIOLATION",
        "同名正文小节不唯一，不能安全地局部更新。",
      );
    const match = matches[0];
    if (!match && !content) continue;
    const start = match?.start ?? tail;
    const end = anchors.find((anchor) => anchor.start > start)?.start ?? tail;
    // A role tag embedded in a section must not be lost or copied twice.
    const embedded = tags.filter((tag) => tag.start >= start && tag.end <= end);
    if (
      embedded.length &&
      heading === headings[1] &&
      patch.scope === undefined
    ) {
      changes.push({ start, end, content });
    } else {
      const retained = embedded.map((tag) =>
        existingSpec.slice(tag.start, tag.end),
      );
      changes.push({
        start,
        end,
        content: [content, ...retained].filter(Boolean).join("\n"),
      });
    }
  }
  let result = "";
  let cursor = 0;
  for (const { start, end, content } of changes.sort(
    (a, b) => a.start - b.start,
  )) {
    result += existingSpec.slice(cursor, start);
    if (content) result += `\n${content}\n`;
    cursor = end;
  }
  return result + existingSpec.slice(cursor);
}

export function requireStoryScope(spec: string): void {
  const anchors = sectionAnchors(spec);
  const sections = anchors.filter(({ heading }) => heading === headings[1]);
  const scope = sections[0];
  if (scope && sections.length === 1) {
    const end = anchors.find(({ start }) => start > scope.start)?.start;
    const body = spec.slice(scope.bodyStart, end);
    for (const match of body.matchAll(htmlFragments)) {
      if (match.groups?.footer !== undefined) continue;
      const text = match[0].replace(/&nbsp;|&#160;|&#xA0;/giu, "").trim();
      if (
        text &&
        !text.startsWith("<") &&
        !text.startsWith(exclusion) &&
        !visibleRoleTag.test(text)
      )
        return;
    }
  }
  throw new BztError("MISSING_REQUIRED", "本次实现范围不能为空。", {
    missing: ["scope"],
  });
}

function exclusionItems(text: string): string[] {
  return text
    .split(/\r\n?|\n/u)
    .map((line) => line.trim())
    .filter(Boolean)
    .map((line) => `<li>${exclusion}${escapeText(line)}</li>`);
}
