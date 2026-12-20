import { describe, expect, it } from "vitest";
import type { TeamEvent } from "@nexuscore/contracts";
import { fetchAllTeamEvents, mergeTeamEvents, MAX_TEAM_EVENTS } from "./teamState.js";

function makeEvent(seq: number, tag = "e"): TeamEvent {
  return {
    seq,
    team_id: "t-1",
    ts: "2026-12-18T00:00:00.000Z",
    type: "message.created",
    data: { tag, seq },
  } as unknown as TeamEvent;
}

describe("mergeTeamEvents", () => {
  it("重叠 seq 去重并按 seq 升序", () => {
    const base = [makeEvent(3), makeEvent(1)];
    const extra = [makeEvent(2), makeEvent(1, "dup")];
    const merged = mergeTeamEvents(base, extra);
    expect(merged.map((event) => event.seq)).toEqual([1, 2, 3]);
    expect(merged[0]?.data["tag"]).toBe("e"); // base 优先
  });

  it("超过上限保留最后 MAX_TEAM_EVENTS 条", () => {
    const base = Array.from({ length: MAX_TEAM_EVENTS }, (_, index) => makeEvent(index + 1));
    const extra = [makeEvent(MAX_TEAM_EVENTS + 1)];
    const merged = mergeTeamEvents(base, extra);
    expect(merged).toHaveLength(MAX_TEAM_EVENTS);
    expect(merged[0]?.seq).toBe(2);
    expect(merged[merged.length - 1]?.seq).toBe(MAX_TEAM_EVENTS + 1);
  });

  it("extra 中更大 seq 的实时事件不因回填被丢弃", () => {
    const base = [makeEvent(1), makeEvent(2)];
    const extra = [makeEvent(2), makeEvent(5), makeEvent(9)];
    expect(mergeTeamEvents(base, extra).map((event) => event.seq)).toEqual([1, 2, 5, 9]);
  });
});

describe("fetchAllTeamEvents", () => {
  it("3 页（has_more=true,true,false）合并全部事件且只请求 3 次", async () => {
    const requested: number[] = [];
    const pages = [
      { events: [makeEvent(1), makeEvent(2)], last_seq: 2, head_seq: 6, has_more: true },
      { events: [makeEvent(3), makeEvent(4)], last_seq: 4, head_seq: 6, has_more: true },
      { events: [makeEvent(5), makeEvent(6)], last_seq: 6, head_seq: 6, has_more: false },
    ];
    const result = await fetchAllTeamEvents(async (after, limit) => {
      requested.push(after);
      expect(limit).toBe(300);
      return pages[requested.length - 1]!;
    }, 0, 300, 100);

    expect(requested).toEqual([0, 2, 4]);
    expect(result.pages).toBe(3);
    expect(result.events.map((event) => event.seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(result.lastSeq).toBe(6);
    expect(result.truncated).toBe(false);
  });

  it("页数上限触发停止并标记 truncated", async () => {
    let calls = 0;
    const result = await fetchAllTeamEvents(async (after) => {
      calls += 1;
      return { events: [makeEvent(after + 1)], last_seq: after + 1, head_seq: 999, has_more: true };
    }, 0, 1, 3);
    expect(calls).toBe(3);
    expect(result.pages).toBe(3);
    expect(result.truncated).toBe(true);
    expect(result.lastSeq).toBe(3);
  });

  it("空页停止", async () => {
    let calls = 0;
    const result = await fetchAllTeamEvents(async (after) => {
      calls += 1;
      return { events: [], last_seq: after, head_seq: after, has_more: true };
    }, 7, 300, 100);
    expect(calls).toBe(1);
    expect(result.pages).toBe(1);
    expect(result.events).toEqual([]);
    expect(result.lastSeq).toBe(7);
  });

  it("增量 refresh 从 after=cursor 起仅拉新增", async () => {
    const requested: number[] = [];
    const result = await fetchAllTeamEvents(async (after) => {
      requested.push(after);
      return { events: [makeEvent(after + 1)], last_seq: after + 1, head_seq: 301, has_more: false };
    }, 300, 300, 50);
    expect(requested).toEqual([300]);
    expect(result.events.map((event) => event.seq)).toEqual([301]);
    expect(result.lastSeq).toBe(301);
  });
});
