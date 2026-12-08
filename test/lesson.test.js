import assert from "node:assert/strict";
import {readFileSync} from "node:fs";
import {mkdtemp, rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import test from "node:test";

import {edit} from "../editor/edit.js";
import {lessonCSV, lessonHTML} from "../exchange/lesson-cards.js";
import {lessonShape} from "../model/lesson.js";
import {createStore} from "../server/store.js";
import {createLessonStore} from "../server/lesson-store.js";
import {app} from "../server/http.js";
import {lessonTopology, preview} from "../topology/teaching.js";

const seed = JSON.parse(readFileSync(new URL("../fixtures/paper-signals.json", import.meta.url), "utf8"));
const source = "send/S1/out";
const watcher1 = "receive/O1/in";
const watcher2 = "receive/O2/in";
const draft = {
  title: "课堂传播 <参考>",
  aim: "保留原观察记录",
  sources: [source],
  watched: [watcher1, watcher2],
  steps: [
    {label: "有值", note: "按原图接线", assignments: {[source]: "短音"}, expected: {[watcher1]: "短音", [watcher2]: "长音"}},
    {label: "空白", assignments: {}, expected: {[watcher2]: "未指定"}},
  ],
};

test("class values are read through the existing cross-page and bus connections", () => {
  const topology = lessonTopology(seed);
  const steps = preview(topology, lessonShape(draft, topology));
  assert.deepEqual(steps[0].readings.map(item => item.value), ["短音", "短音"]);
  assert.deepEqual(steps[0].readings.map(item => item.result), ["match", "difference"]);
  assert.equal(steps[0].readings[1].contributors[0].endpoint.key, source);
  assert.equal(steps[1].readings[0].result, "observe");
  assert.equal(steps[1].readings[1].value, "未指定");
});

test("unavailable and conflicting sources are handled by role and actual membership", () => {
  const changed = edit(edit(seed, {type: "add-node", page: "send", node: {
    id: "N01", kind: "symbol", family: "source", variant: "plain", label: "附加来源", x: 125, y: 175,
  }}), {type: "connect", page: "send", wire: {
    id: "C1", a: {node: "N01", pin: "out"}, b: {node: "J1", pin: "tap"},
  }});
  const topology = lessonTopology(changed);
  const both = "send/N01/out";
  const plan = lessonShape({...draft, sources: [source, both], steps: [{
    label: "冲突", assignments: {[source]: "静默", [both]: "长音"}, expected: {[watcher1]: "冲突"},
  }]}, topology);
  const actual = preview(topology, plan)[0].readings;
  assert.equal(actual[0].value, "冲突");
  assert.equal(actual[0].contributors.length, 2);
  assert.throws(() => lessonShape({...draft, sources: ["send/S1/ref"]}, topology), /未知端点/);
});

const twoSourceDraft = () => edit(edit(seed, {type: "add-node", page: "send", node: {
  id: "N01", kind: "symbol", family: "source", variant: "plain", label: "附加来源", x: 125, y: 175,
}}), {type: "connect", page: "send", wire: {
  id: "C1", a: {node: "N01", pin: "out"}, b: {node: "J1", pin: "tap"},
}});

test("a step can shut a source so the remaining driver decides, and full shutdown reads 停止驱动", () => {
  const topology = lessonTopology(twoSourceDraft());
  const extra = "send/N01/out";
  const plan = lessonShape({...draft, sources: [source, extra], steps: [
    {label: "关掉一只", assignments: {[extra]: "长音"}, disabled: [source],
     expected: {[watcher1]: "长音", [watcher2]: "长音"}},
    {label: "全部退出", assignments: {}, disabled: [source, extra],
     expected: {[watcher1]: "停止驱动", [watcher2]: "停止驱动"}},
    {label: "留空", assignments: {}, expected: {[watcher1]: "未指定"}},
  ]}, topology);
  const [solo, allOff, blank] = preview(topology, plan);
  assert.deepEqual(solo.readings.map(item => item.value), ["长音", "长音"]);
  assert.deepEqual(solo.readings.map(item => item.result), ["match", "match"]);
  assert.deepEqual(solo.readings[0].contributors.map(item => item.endpoint.key), [extra]);
  assert.deepEqual(allOff.readings.map(item => item.value), ["停止驱动", "停止驱动"]);
  assert.deepEqual(allOff.readings.map(item => item.result), ["match", "match"]);
  assert.equal(blank.readings[0].value, "未指定");
  assert.equal(blank.readings[0].result, "match");
});

test("shutdown sources are validated per step like assignments", () => {
  const topology = lessonTopology(seed);
  assert.throws(() => lessonShape({...draft, steps: [
    {label: "矛盾", assignments: {[source]: "短音"}, disabled: [source], expected: {}},
  ]}, topology), /既给值又关闭/);
  assert.throws(() => lessonShape({...draft, steps: [
    {label: "未知", assignments: {}, disabled: ["send/S1/ref"], expected: {}},
  ]}, topology), /未知端点/);
  assert.throws(() => lessonShape({...draft, steps: [
    {label: "重复", assignments: {}, disabled: [source, source], expected: {}},
  ]}, topology), /重复项/);
  const legacy = lessonShape(draft, topology);
  assert.deepEqual(legacy.steps[0].disabled, []);
  assert.equal(preview(topology, legacy)[1].readings[1].value, "未指定");
});

test("saved shutdown steps survive archiving and reruns stay per-step", async () => {
  const folder = await mkdtemp(join(tmpdir(), "circuitfolio-lesson-off-"));
  try {
    const filename = join(folder, "draft.json");
    const wired = twoSourceDraft();
    const base = createStore(filename, wired);
    const desk = createLessonStore(filename, base);
    const extra = "send/N01/out";
    const record = desk.record({baseRevision: 0, archiveRevision: 0, plan: {
      ...draft, sources: [source, extra],
      steps: [
        {label: "关掉一只", assignments: {[extra]: "长音"}, disabled: [source], expected: {[watcher1]: "长音"}},
        {label: "全部退出", assignments: {}, disabled: [source, extra], expected: {[watcher1]: "停止驱动"}},
        {label: "留空", assignments: {}, expected: {[watcher1]: "未指定"}},
      ],
    }});
    assert.equal(record.steps[1].readings[0].value, "停止驱动");
    const reopened = createLessonStore(filename, base);
    const again = reopened.get(record.id);
    assert.equal(again.steps[0].readings[0].value, "长音");
    assert.equal(again.steps[1].readings[0].value, "停止驱动");
    assert.equal(again.steps[2].readings[0].value, "未指定");
    base.save(edit(wired, {type: "remove-node", page: "send", id: "N01"}), 0);
    const rerun = reopened.recheck(record.id, "1");
    assert.equal(rerun.omissions[0].key, extra);
    const solo = rerun.rows.find(row => row.number === 1 && row.endpoint.key === watcher1);
    assert.equal(solo.valueBefore, "长音");
    assert.equal(solo.valueNow, "停止驱动");
    assert.equal(solo.kind, "value");
    const allOff = rerun.rows.find(row => row.number === 2 && row.endpoint.key === watcher1);
    assert.equal(allOff.valueNow, "停止驱动");
    assert.equal(allOff.kind, "group");
    const blank = rerun.rows.find(row => row.number === 3 && row.endpoint.key === watcher1);
    assert.equal(blank.valueNow, "未指定");
    assert.equal(blank.kind, "group");
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
});

test("saved lesson and current rerun do not conflate changed roles or readings", async () => {
  const folder = await mkdtemp(join(tmpdir(), "circuitfolio-lesson-"));
  try {
    const filename = join(folder, "draft.json");
    const base = createStore(filename, seed);
    const saved = createLessonStore(filename, base);
    const record = saved.record({baseRevision: 0, archiveRevision: 0, plan: draft});
    const added = edit(seed, {type: "remove-alias", id: "A1"});
    base.save(added, 0);
    const reopened = createLessonStore(filename, base);
    assert.equal(reopened.get(record.id).steps[0].readings[1].value, "短音");
    const difference = reopened.recheck(record.id, "1");
    assert.deepEqual(difference.revisions, [0, 1]);
    assert.equal(difference.rows.find(row => row.endpoint.key === watcher2 && row.number === 1).kind, "value");
    assert.throws(() => reopened.recheck(record.id, "0"), /更新/);
    const without = edit(added, {type: "remove-node", page: "receive", id: "O1"});
    base.save(without, 1);
    assert.equal(reopened.recheck(record.id, "2").omissions[0].key, watcher1);
    assert.throws(() => reopened.record({baseRevision: 0, archiveRevision: 0, plan: draft}), /变了/);
    assert.match(lessonCSV(record, {kind: "difference", step: 1}), /O2\/in/);
    assert.doesNotMatch(lessonCSV(record, {kind: "difference", step: 1}), /O1\/in/);
    const student = lessonHTML(record, false);
    assert.match(student, /学生观察纸/);
    assert.match(student, /&lt;参考&gt;/);
    assert.doesNotMatch(student, /实际来源|短音|长音/);
    assert.match(lessonHTML(record, true), /真正|实际来源/);
  } finally {
    await rm(folder, {recursive: true, force: true});
  }
});

test("HTTP serves a saved lesson, its restricted CSV and a standalone card", async () => {
  const dest = await mkdtemp(join(tmpdir(), "circuitfolio-lesson-http-"));
  const server = app(join(dest, "draft.json"));
  try {
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    const url = "http://127.0.0.1:" + server.address().port + "/api/lesson-desk";
    const response = await fetch(url + "/records", {
      method: "POST", headers: {"Content-Type": "application/json"},
      body: JSON.stringify({baseRevision: 0, archiveRevision: 0, plan: draft}),
    });
    assert.equal(response.status, 201);
    const saved = await response.json();
    const endpoint = url + "/records/" + saved.id;
    const csv = await fetch(endpoint + "/data.csv?kind=match&step=1&page=receive");
    assert.equal(csv.status, 200);
    const data = await csv.text();
    assert.match(data, /receive\/O1\/in/);
    assert.doesNotMatch(data, /receive\/O2\/in/);
    assert.equal((await fetch(endpoint + "/data.csv?step=5")).status, 400);
    assert.match(await (await fetch(endpoint + "/student.html")).text(), /学生观察纸/);
    assert.equal((await fetch(endpoint + "/recheck.csv?revision=1")).status, 409);
  } finally {
    await new Promise(resolve => server.close(resolve));
    await rm(dest, {recursive: true, force: true});
  }
});

