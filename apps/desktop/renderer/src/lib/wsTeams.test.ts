import { describe, expect, it } from "vitest";
import type { NexusEvent, TeamEvent } from "@nexuscore/contracts";
import {
  NexusSocket,
  type ConnectionStatus,
  type SocketMessageEvent,
  type WebSocketLike,
} from "./ws.js";

class FakeSocket implements WebSocketLike {
  readyState = 0;
  onopen: ((event: unknown) => void) | null = null;
  onmessage: ((event: SocketMessageEvent) => void) | null = null;
  onclose: ((event: unknown) => void) | null = null;
  onerror: ((event: unknown) => void) | null = null;
  readonly sent: string[] = [];

  constructor(readonly url: string) {}

  send(data: string): void {
    this.sent.push(data);
  }

  close(): void {
    this.readyState = 3;
    this.onclose?.(null);
  }

  emit(payload: unknown): void {
    const data = typeof payload === "string" ? payload : JSON.stringify(payload);
    this.onmessage?.({ data });
  }
}

interface Harness {
  readonly socket: NexusSocket;
  readonly fake: FakeSocket;
  readonly events: NexusEvent[];
  readonly teamEvents: TeamEvent[];
  readonly readies: number[];
  readonly statuses: ConnectionStatus[];
}

function createHarness(): Harness {
  const events: NexusEvent[] = [];
  const teamEvents: TeamEvent[] = [];
  const readies: number[] = [];
  const statuses: ConnectionStatus[] = [];
  let fake: FakeSocket | null = null;

  const socket = new NexusSocket({
    getLastSeq: () => 0,
    onEvent: (event) => events.push(event),
    onReady: (info) => readies.push(info.head_seq),
    onStatus: (status) => statuses.push(status),
    onTeamEvent: (event) => teamEvents.push(event),
    createSocket: (url) => {
      fake = new FakeSocket(url);
      return fake;
    },
    buildUrl: (afterSeq) => `ws://localhost/ws?after_seq=${afterSeq}`,
  });
  socket.start();

  if (fake === null) throw new Error("未创建 fake socket");
  return { socket, fake: fake as FakeSocket, events, teamEvents, readies, statuses };
}

function makeTeamEvent(overrides: Partial<TeamEvent> = {}): TeamEvent {
  return {
    seq: 1,
    team_id: "t1",
    ts: "2026-12-18T00:00:00.000Z",
    type: "team.created",
    data: { team: { id: "t1" } },
    ...overrides,
  };
}

describe("ws：team.event 回调", () => {
  it("收到合法 team.event 时以该对象调用 onTeamEvent", () => {
    const harness = createHarness();
    const event = makeTeamEvent();
    harness.fake.emit({ type: "team.event", event });

    expect(harness.teamEvents).toHaveLength(1);
    expect(harness.teamEvents[0]).toEqual(event);
    expect(harness.events).toHaveLength(0);
  });

  it("形状不合法的 team.event 被忽略", () => {
    const harness = createHarness();
    harness.fake.emit({ type: "team.event", event: { seq: 1, ts: "x", type: "team.created", data: {} } });
    harness.fake.emit({ type: "team.event", event: { seq: 1, team_id: "t1", ts: "x", type: "t", data: 1 } });
    harness.fake.emit({ type: "team.event", event: { seq: "1", team_id: "t1", ts: "x", type: "t", data: {} } });
    harness.fake.emit({ type: "team.event" });

    expect(harness.teamEvents).toHaveLength(0);
  });

  it("既有 event / ready 流程不受影响", () => {
    const harness = createHarness();
    harness.fake.emit({ type: "ready", head_seq: 7 });
    harness.fake.emit({
      type: "event",
      event: {
        seq: 8,
        session_id: "s1",
        turn_id: "t1",
        ts: "2026-12-18T00:00:00.000Z",
        type: "item.text.delta",
        data: { delta: "hi" },
      },
    });
    harness.fake.emit({ type: "team.event", event: makeTeamEvent({ seq: 2 }) });

    expect(harness.readies).toEqual([7]);
    expect(harness.socket.getStatus()).toBe("connected");
    expect(harness.events).toHaveLength(1);
    expect(harness.events[0]?.seq).toBe(8);
    expect(harness.teamEvents).toHaveLength(1);
    expect(harness.teamEvents[0]?.seq).toBe(2);
  });
});
