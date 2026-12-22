/**
 * B6 可写范围：真强制的判据只有这一份。
 *
 * 三种状态分得清清楚楚，以前全糊在一起：
 * - null = 没限定，整个项目都能写（提示词也这么说）；
 * - []   = 只读。以前空范围判只读后却给 shared 主工作区、提示词还写
 *          「未限定」，方向完全反了；现在空范围拿固定快照，程序还会
 *          查快照里有没有被写过；
 * - [..] = 路径前缀或 glob。`src` 是 src 本身和它下面全部，
 *          `src/*.ts` 只一层，`docs/**` 任意层。
 *
 * 成员级和任务级取交集——成员级以前是死字段（S1B B-10），存了不用。
 * 交集只保留两边都覆盖的那部分：两边对不上就是空集，也就是只读，
 * 不静默放宽成哪一边。
 */
import { ERROR_CODES, loc } from "@nexuscore/contracts";
import { HttpError } from "../errors.js";

/** 范围条目规整：相对、正斜杠、不许 .. 和绝对路径。写错当场拒，不猜。 */
export function normalizeScopeEntry(raw: string): string {
  const replaced = raw.trim().replaceAll("\\", "/");
  if (replaced.startsWith("/") || /^[a-zA-Z]:/.test(replaced)) {
    throw new HttpError(
      ERROR_CODES.TEAM_INVALID_TASK,
      loc(`可写范围「${raw}」不是项目内的相对路径`, `Writable scope “${raw}” isn't a relative path inside the project`),
      loc("写相对路径或 glob，比如 src、src/*.ts、docs/**；绝对路径和 .. 不收", "Write a relative path or glob, like src, src/*.ts or docs/**; absolute paths and .. aren't accepted"),
    );
  }
  const parts = replaced.split("/");
  if (parts.includes("..")) {
    throw new HttpError(
      ERROR_CODES.TEAM_INVALID_TASK,
      loc(`可写范围「${raw}」不是项目内的相对路径`, `Writable scope “${raw}” isn't a relative path inside the project`),
      loc("写相对路径或 glob，比如 src、src/*.ts、docs/**；绝对路径和 .. 不收", "Write a relative path or glob, like src, src/*.ts or docs/**; absolute paths and .. aren't accepted"),
    );
  }
  const v = parts.filter((seg) => seg !== "" && seg !== ".").join("/");
  if (v === "") return "**";
  return v;
}

export function normalizeScopeEntries(
  input: readonly string[] | null | undefined,
): string[] | null {
  if (input === null || input === undefined) return null;
  return [...new Set(input.filter((v) => v.trim() !== "").map(normalizeScopeEntry))];
}

function isGlob(entry: string): boolean {
  return entry.includes("*") || entry.includes("?");
}

function globToRegExp(entry: string): RegExp {
  let out = "";
  for (let i = 0; i < entry.length; i += 1) {
    const c = entry[i] as string;
    if (c === "*") {
      if (entry[i + 1] === "*") {
        // ** 跨层；**/ 连斜杠一起吃，这样 docs/**/a 也认 docs/a。
        if (entry[i + 2] === "/") {
          out += "(?:.*/)?";
          i += 2;
        } else {
          out += ".*";
          i += 1;
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    }
  }
  return new RegExp(`^${out}$`);
}

/** 一个相对路径在不在某个条目里。非 glob 条目按目录前缀算。 */
export function scopeEntryCovers(entry: string, rel: string): boolean {
  if (entry === "**") return true;
  if (isGlob(entry)) return globToRegExp(entry).test(rel);
  return rel === entry || rel.startsWith(`${entry}/`);
}

/** null 全放行，[] 全拦下，其余逐条判。 */
export function scopeCovers(scope: readonly string[] | null, rel: string): boolean {
  if (scope === null) return true;
  return scope.some((entry) => scopeEntryCovers(entry, rel));
}

export function outOfScope(scope: readonly string[] | null, rels: readonly string[]): string[] {
  if (scope === null) return [];
  return rels.filter((rel) => !scopeCovers(scope, rel));
}

/**
 * 两级范围交集。条目两两比：一条完全落在另一条里就留小的那条；
 * glob 和 glob 只在字面相同或一边是另一边的目录前缀时才认——
 * glob 交集算不准的时候宁可收紧（丢掉这对），不放宽。
 * 判不准丢掉的对数由调用方记进基线，界面看得见范围为什么变小了。
 */
export function intersectScopes(
  a: readonly string[] | null,
  b: readonly string[] | null,
): { scope: string[] | null; droppedPairs: number } {
  if (a === null) return { scope: b === null ? null : [...b], droppedPairs: 0 };
  if (b === null) return { scope: [...a], droppedPairs: 0 };
  if (a.length === 0 || b.length === 0) return { scope: [], droppedPairs: 0 };
  const out = new Set<string>();
  let dropped = 0;
  for (const x of a) {
    for (const y of b) {
      if (x === y) {
        out.add(x);
        continue;
      }
      // 非 glob 的一方当目录看：另一方的字面路径部分落在它里面就留另一方。
      const literalPart = (e: string): string => {
        const at = e.search(/[*?]/);
        if (at === -1) return e;
        const head = e.slice(0, at);
        return head.includes("/") ? head.slice(0, head.lastIndexOf("/")) : "";
      };
      if (!isGlob(x) && literalPart(y) !== "" && scopeEntryCovers(x, literalPart(y))) {
        out.add(y);
        continue;
      }
      if (!isGlob(y) && literalPart(x) !== "" && scopeEntryCovers(y, literalPart(x))) {
        out.add(x);
        continue;
      }
      if (x === "**") { out.add(y); continue; }
      if (y === "**") { out.add(x); continue; }
      // 两个非 glob 且互不包含是真不相交，不算「判不准」。
      if (isGlob(x) || isGlob(y)) dropped += 1;
    }
  }
  return { scope: [...out], droppedPairs: dropped };
}

/** 提示词里怎么说范围。空集就明说只读，别再写「未限定」。 */
export function describeScope(scope: readonly string[] | null): string {
  if (scope === null) return "未限定（整个项目都能写，但只改任务需要的）";
  if (scope.length === 0) {
    return "只读：你拿到的是固定快照，不要写任何文件。程序会查快照有没有被改过，改了任务会进 review，主工作区不会受影响。";
  }
  return `${scope.join("、")}（程序会在合并前按这个范围核对全部变更，范围外的文件会拦下整单进 review，不会只挑合规的合并）`;
}
