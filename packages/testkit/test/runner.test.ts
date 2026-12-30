import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createNetwork, RelayModel, runScenario, type Scenario, scenarioArb } from "../src/index.ts";

const block = (client: number, start: number, len: number) => ({
  client,
  start,
  len,
  lamport: 1,
  payload: new Uint8Array(len),
});

describe("relay model (ADR 0002 §6)", () => {
  it("accepts contiguous blocks, drops duplicates and rejects gaps and overlaps whole", () => {
    const relay = new RelayModel();
    expect(relay.ingest([block(1, 0, 2), block(1, 2, 1)])).toEqual({ ok: true });
    expect(relay.ingest([block(1, 1, 2)])).toEqual({ ok: true });
    expect(relay.head).toBe(2);
    expect(relay.ingest([block(1, 2, 2)])).toEqual({ ok: false, client: 1, expected: 3 });
    expect(relay.ingest([block(2, 0, 1), block(1, 4, 1)])).toEqual({ ok: false, client: 1, expected: 3 });
    expect(relay.since(0).map((b) => b.client)).toEqual([1, 1]);
  });
});

describe("network model (ADR 0006 §2)", () => {
  it("delivers any element, duplicates without popping, drops, and blocks across partitions", () => {
    const [a, b, c] = [1, 2, 3].map((n) => Uint8Array.of(n)) as [Uint8Array, Uint8Array, Uint8Array];
    const network = createNetwork();
    for (const update of [a, b, c]) network.send(0, 1, update);
    expect(network.dup(0, 1, 4)).toBe(b);
    network.partition([[0], [1]]);
    expect(network.deliver(0, 1, 0)).toBeUndefined();
    network.heal();
    expect(network.deliver(0, 1, 2)).toBe(c);
    network.drop(0, 1, 0);
    expect(network.pending()).toBe(1);
    expect(network.deliver(0, 1, 0)).toBe(b);
    expect(network.deliver(1, 0, 0)).toBeUndefined();
  });
});

describe("scenario runner", () => {
  it("is deterministic and survives the removal of any step", () => {
    fc.assert(
      fc.property(scenarioArb({ maxSteps: 30 }), fc.nat(), (scenario, i) => {
        const outcome = runScenario(scenario);
        expect(outcome.failures).toEqual([]);
        expect(runScenario(scenario)).toEqual(outcome);
        const steps = scenario.steps.filter((_, at) => at !== i % (scenario.steps.length || 1));
        expect(runScenario({ ...scenario, steps }).failures).toEqual([]);
      }),
      { numRuns: 50 },
    );
  });

  it("reports the labels a scenario covers", () => {
    const set = (r: number): Scenario["steps"][number] => ({
      t: "local",
      r,
      txn: [{ kind: "set", container: 0, key: 0, value: r }],
    });
    const scenario: Scenario = {
      v: 1,
      replicas: 2,
      clientIdOrder: [1, 0],
      steps: [set(0), set(0), set(1), { t: "deliver", from: 0, to: 1, pick: 1 }, { t: "reload", r: 1 }],
    };
    const { converged, labels } = runScenario(scenario);
    expect(converged).toBe(true);
    for (const label of ["concurrentSameKey", "outOfCausalOrder", "reloadMidScenario"] as const) {
      expect(labels).toContain(label);
    }
    expect(labels).not.toContain("concurrentSameGap");
  });
});
