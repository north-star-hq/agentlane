import assert from 'node:assert/strict';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import type { DeviceBackend } from '../../src/devices/backend.ts';
import { DeviceBackendError, TemplateUnfit } from '../../src/devices/backend.ts';
import { reportPrunable } from '../../src/registry/prune.ts';
import type { Registry } from '../../src/registry/registry.ts';
import { TEMPLATE_RETRY_MS, TEMPLATE_STUCK_MS } from '../../src/registry/templates.ts';
import type { ClaimedDevice, Lane } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { runSweep, sweepDue } from '../../src/up/sweep.ts';
import { tempDir, type FakeDevices } from '../support/fakes.ts';
import { world, type World } from '../support/world.ts';

function mac(t: TestContext, config: Parameters<typeof world>[0] = {}): World {
  const w = world(config);
  t.after(() => {
    w.close();
  });
  w.devices.useTemplates('23F77 1');
  return w;
}

async function take(w: World, folder: string): Promise<{ lane: Lane; device: ClaimedDevice; notes: string[] }> {
  const { lane, notes } = await w.registry().claim(w.request(w.procs.owner(), w.folder(folder), { services: [] }));
  assert.ok(lane.device);
  return { lane, device: lane.device, notes };
}

async function sweep(w: World, ios: DeviceBackend = w.devices): Promise<string[]> {
  const report = await runSweep({
    dir: w.dir,
    env: { PATH: process.env.PATH, HOME: tempDir('templates-home') },
    processes: w.procs,
    system: realServiceSystem,
    clock: w.clock,
    devices: { ios },
    ports: w.probe,
    config: w.config,
    self: w.procs.spawn(),
  });
  return report.templates.map(o => o.kind);
}

function due(w: World): boolean {
  return sweepDue({ dir: w.dir, clock: w.clock, processes: w.procs });
}

const templates = (devices: FakeDevices) => devices.all().filter(d => d.name.startsWith('agentlane-template-'));

const copies = (w: World) => w.devices.calls.filter(c => c.startsWith('copy ')).map(c => c.split(' ').slice(1));

function onlyTemplate(w: World) {
  const [template, ...more] = templates(w.devices);
  assert.ok(template && more.length === 0, 'there is not exactly one template');
  return template;
}

test('the sweep after a first claim makes a template, later simulators are copied from it, and none of claim, borrow or a full pool hands it out', async t => {
  const w = mac(t, { poolSize: 3 });
  const first = await take(w, 'a');
  assert.deepEqual(copies(w), []);
  assert.equal(due(w), true);
  assert.deepEqual(await sweep(w), ['made']);
  assert.equal(due(w), false);
  const template = onlyTemplate(w);
  assert.equal(template.booted, false);

  const second = await take(w, 'b');
  const lent = w.registry().borrow(second.lane, 5);
  assert.equal(lent.devices.length, 1);
  assert.deepEqual(copies(w), [
    [template.id, second.device.id],
    [template.id, lent.devices[0]?.id],
  ]);
  await assert.rejects(take(w, 'c'), /no pool simulator is free/);
  const handed = [first.device, second.device, ...lent.devices].map(d => d.id);
  assert.equal(handed.includes(template.id), false);
  assert.equal(onlyTemplate(w).id, template.id);
});

test('a copy that fails leaves the lane its new simulator and says so, and a template that was used is replaced', async t => {
  const w = mac(t);
  await take(w, 'a');
  await sweep(w);
  const used = onlyTemplate(w);

  w.devices.failCopy = new DeviceBackendError('No space left on device');
  const full = await take(w, 'b');
  assert.ok(w.devices.all().some(d => d.id === full.device.id));
  assert.match(full.notes.join('\n'), /could not copy agentlane-template-\w+ into agentlane-pool-\w+.*No space left on device/);
  assert.equal(due(w), false, 'a passing failure costs the template');

  w.devices.failCopy = new TemplateUnfit('it has been booted');
  const booted = await take(w, 'c');
  assert.ok(w.devices.all().some(d => d.id === booted.device.id));
  w.devices.failCopy = null;
  assert.deepEqual(await sweep(w), ['made']);
  assert.notEqual(onlyTemplate(w).id, used.id);
});

test("a template of an earlier build isn't copied, and is deleted for one of the build the Mac has now", async t => {
  const w = mac(t);
  await take(w, 'a');
  await sweep(w);
  const old = onlyTemplate(w);
  w.devices.useTemplates('23F80 2');
  await take(w, 'b');
  assert.deepEqual(copies(w), []);
  assert.deepEqual(await sweep(w), ['made']);
  assert.notEqual(onlyTemplate(w).id, old.id);
  const { device } = await take(w, 'c');
  assert.deepEqual(copies(w), [[onlyTemplate(w).id, device.id]]);
});

test('what a sweep that died left half made is never copied and goes when the next sweep makes the template, which a live one keeps to itself', async t => {
  const w = mac(t);
  await take(w, 'a');
  const maker = w.procs.spawn();
  const half = w.registry({ self: maker });
  const [wanted] = half.templatesDue();
  assert.ok(wanted);
  const name = half.takeTemplate(wanted);
  const setup = w.devices.addByHand(`${name ?? ''}-setup`, true);
  const unfilled = w.devices.addByHand(name ?? '', false);
  await take(w, 'b');
  assert.deepEqual(copies(w), []);

  await w.clock.advance(TEMPLATE_STUCK_MS);
  assert.deepEqual(await sweep(w), [], 'a sweep took a template from the live process making it');
  w.procs.kill(maker.pid);
  assert.deepEqual(await sweep(w), ['made']);
  assert.equal([setup, unfilled].includes(onlyTemplate(w).id), false);
});

test('a template that cannot be made leaves nothing behind and is not tried again for a day', async t => {
  const w = mac(t);
  await take(w, 'a');
  w.devices.failBoot = true;
  assert.deepEqual(await sweep(w), ['failed']);
  assert.deepEqual(templates(w.devices), []);
  assert.match(w.registry().status().templates[0]?.problem ?? '', /boot failed/);
  await take(w, 'b');
  assert.equal(due(w), false);
  await w.clock.advance(TEMPLATE_RETRY_MS);
  assert.equal(due(w), true);
});

test('prune deletes a template, keeps one being made, and leaves one another registry on the Mac records', async t => {
  const w = mac(t);
  await take(w, 'a');
  await sweep(w);
  const other = world();
  t.after(() => {
    other.close();
  });
  const ctx = {
    env: { HOME: path.dirname(w.dir), AGENTLANE_STATE_DIR: other.dir, AGENT_ENV_STATE_DIR: w.dir },
    cwd: other.folder('a'),
    lockWaitMs: 1000,
  };
  const listing = (registry: Registry) => reportPrunable(registry.prunable(), ctx);
  const elsewhere = listing(other.registry({ devices: { ios: w.devices } }));
  assert.deepEqual(elsewhere.orphans, []);
  assert.match(elsewhere.kept.find(d => d.name === onlyTemplate(w).name)?.reason ?? '', /^the registry in .* records it$/);

  const registry = w.registry();
  const [listed] = registry.prunable().templates;
  assert.ok(listed);
  assert.equal(registry.pruneTemplate(listed).outcome, 'deleted');
  assert.deepEqual(templates(w.devices), []);

  await take(w, 'b');
  const [wanted] = registry.templatesDue();
  assert.ok(wanted);
  const name = registry.takeTemplate(wanted) ?? '';
  w.devices.addByHand(`${name}-setup`, false);
  const making = registry.prunable();
  assert.deepEqual([making.templates, making.unrecorded], [[], []]);
  assert.equal(
    making.kept.some(d => d.name === name),
    true,
  );
  assert.deepEqual(listing(other.registry({ devices: { ios: w.devices } })).orphans, []);
});
