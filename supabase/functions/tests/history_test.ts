// Historik: perioder, Tibbers historik och SAJ-signering.
import { assert, assertEquals } from "jsr:@std/assert@1";
import * as L from "../_shared/logic.ts";
import { parseTibberHistory } from "../_shared/sources.ts";
import { encryptPassword, parseSajStats, signParams } from "../_shared/saj.ts";

const loc = (t: Date) => { const l = L.local(t); return `${l.date} ${String(l.h).padStart(2, "0")}:${String(l.mi).padStart(2, "0")}`; };

Deno.test("dag, vecka, månad, kvartal, halvår och år", () => {
  const d = L.period("day", "2026-12-13");
  assertEquals([loc(d.from), loc(d.to), d.bucket, d.prev, d.next], ["2026-12-13 00:00", "2026-12-14 00:00", "hour", "2026-12-12", "2026-12-14"]);
  const w = L.period("week", "2026-12-13"); // söndag
  assertEquals([w.start, loc(w.to), w.bucket, w.prev, w.next], ["2026-12-07", "2026-12-14 00:00", "day", "2026-11-30", "2026-12-14"]);
  const m = L.period("month", "2026-12-13");
  assertEquals([m.start, m.prev, m.next], ["2026-12-01", "2026-11-01", "2027-01-01"]);
  const q = L.period("quarter", "2026-11-05");
  assertEquals([q.start, q.prev, q.next, q.bucket], ["2026-10-01", "2026-07-01", "2027-01-01", "week"]);
  const h = L.period("half", "2026-03-31");
  assertEquals([h.start, h.prev, h.next, h.bucket], ["2026-01-01", "2025-07-01", "2026-07-01", "month"]);
  const y = L.period("year", "2026-06-15");
  assertEquals([y.start, y.prev, y.next], ["2026-01-01", "2025-01-01", "2027-01-01"]);
});

Deno.test("sommartid: dygnet då klockan ställs fram har 23 timmar", () => {
  const d = L.period("day", "2026-03-29");
  assertEquals((d.to.getTime() - d.from.getTime()) / 3600e3, 23);
});

Deno.test("samma period förra året", () => {
  assertEquals(L.yearBefore(L.period("month", "2026-12-13")).start, "2025-12-01");
  assertEquals(L.yearBefore(L.period("quarter", "2026-12-13")).start, "2025-10-01");
  assertEquals(L.yearBefore(L.period("week", "2026-12-13")).start, "2025-12-08");
});

Deno.test("Tibbers timhistorik slås ihop med såld el", () => {
  const r = parseTibberHistory({
    consumption: { nodes: [
      { from: "2026-12-12T00:00:00.000+01:00", consumption: 1.5, cost: 2.1 },
      { from: "2026-12-12T01:00:00.000+01:00", consumption: null, cost: null },
    ] },
    production: { nodes: [{ from: "2026-12-12T00:00:00.000+01:00", production: 0.2 }] },
  });
  assertEquals(r.length, 1);
  assertEquals(r[0].from.toISOString(), "2026-12-11T23:00:00.000Z");
  assertEquals([r[0].kwh, r[0].cost, r[0].export_kwh], [1.5, 2.1, 0.2]);
  assertEquals(parseTibberHistory({ consumption: { nodes: [] }, production: null }), []);
});

Deno.test("SAJ: lösenord krypteras och anrop signeras", () => {
  assertEquals(encryptPassword("hemligt").length, 32);
  const now = new Date("2026-12-13T08:00:00Z");
  const p = signParams({ plantUid: "abc", deviceSn: undefined, pageNo: 1 }, false, now, "A".repeat(32));
  assertEquals(p.signParams, "plantUid,pageNo,appProjectName,clientDate,lang,timeStamp,random,clientId");
  assertEquals(p.clientDate, "2026-12-13");
  assert(!("deviceSn" in p));
  assert(/^[0-9A-F]{40}$/.test(p.signature));
  const login = signParams({ username: "a@b.se", rememberMe: false }, true, now, "A".repeat(32));
  assertEquals(login.signParams, "appProjectName,clientDate,lang,timeStamp,random,clientId");
  assertEquals(login.rememberMe, "false");
  assertEquals(parseSajStats({ powerNow: "1234", todayPvEnergy: 5.5, todaySellEnergy: null }).pv_w, 1234);
});
