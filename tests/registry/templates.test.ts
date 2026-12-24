import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import type { DeviceBackend } from '../../src/devices/backend.ts';
import { DeviceBackendError, TemplateUnfit } from '../../src/devices/backend.ts';
import { guard } from '../../src/plugin/guard.ts';
import { DEVICE_MEMORY_MB } from '../../src/registry/config.ts';
import { ownerKey } from '../../src/registry/owner.ts';
import { configPath, databasePath } from '../../src/registry/paths.ts';
import { reportPrunable } from '../../src/registry/prune.ts';
import type { Registry } from '../../src/registry/registry.ts';
import { TEMPLATE_PAUSE_MS, TEMPLATE_RETRY_MS, TEMPLATE_UNUSED_MS } from '../../src/registry/templates.ts';
import type { ClaimedDevice, Lane, LaneRequest } from '../../src/registry/types.ts';
import { realServiceSystem } from '../../src/services/system.ts';
import { passBy, runSweep, sweepDue } from '../../src/up/sweep.ts';
import { FakeDevices, tempDir } from '../support/fakes.ts';
import { readRegistry } from '../support/registry-read.ts';
import { world, type World } from '../support/world.ts';

function mac(t: TestContext, config: Parameters<typeof world>[0] = {}): World {
  const w = world(config);
  t.after(() => {
    w.close();
  });
  w.devices.useTemplates('23F77 1');
  const { poolSize, emulatorPoolSize, memoryBudgetMb } = w.config;
  fs.mkdirSync(w.dir, { recursive: true });
  fs.writeFileSync(configPath(w.dir), JSON.stringify({ poolSize, emulatorPoolSize, memoryBudgetGB: memoryBudgetMb / 1000 }));
  return w;
}

async function take(
  w: World,
  folder: string,
  extra: Partial<LaneRequest> = {},
): Promise<{ lane: Lane; device: ClaimedDevice; notes: string[] }> {
  const { lane, notes } = await w.registry().claim(w.request(w.procs.owner(), w.folder(folder), { services: [], ...extra }));
  assert.ok(lane.device);
  return { lane, device: lane.device, notes };
}

async function sweep(w: World, ios: DeviceBackend = w.devices, makesTemplates?: boolean): Promise<string[]> {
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
    ...(makesTemplates === undefined ? {} : { makesTemplates }),
  });
  return report.templates.map(o => o.kind);
}

function due(w: World): boolean {
  return sweepDue({ dir: w.dir, clock: w.clock, processes: w.procs });
}

const templates = (devices: FakeDevices) => devices.all().filter(d => d.name.startsWith('agentlane-template-'));

const running = (w: World) => [...w.devices.all(), ...w.emulators.all()].filter(d => d.booted).map(d => d.name);

/** The names of the pool's rows that stand for devices being created, the only rows of a template that every version reads. */
const placesByName = (w: World): unknown[] =>
  readRegistry(w.dir, db => db.prepare('SELECT name FROM devices WHERE device_id IS NULL').all()).map(row => row.name);

const copies = (w: World) => w.devices.calls.filter(c => c.startsWith('copy ')).map(c => c.split(' ').slice(1));

function onlyTemplate(w: World) {
  const [template, ...more] = templates(w.devices);
  assert.ok(template && more.length === 0, 'there is not exactly one template');
  return template;
}

/** Runs `then` while a sweep's template is booting, beside the simulator it is made on, and returns how that sweep ended. */
async function whileMaking(w: World, then: () => Promise<void>): Promise<string[]> {
  const meanwhile: Promise<void>[] = [];
  w.devices.onBoot = async id => {
    const booting = w.devices.all().find(d => d.id === id);
    if (meanwhile.length > 0 || !booting?.name.endsWith('-setup')) return;
    w.devices.setBooted(id, true);
    meanwhile.push(Promise.resolve().then(then));
    await meanwhile[0];
  };
  const outcome = await sweep(w);
  w.devices.onBoot = null;
  assert.ok(meanwhile.length > 0, 'the sweep made no template');
  await Promise.all(meanwhile);
  return outcome;
}

/** Has a process take the wanted template and die with the simulator it made it on running, and returns the two. */
function dieMaking(w: World): string {
  const maker = w.procs.spawn();
  const registry = w.registry({ self: maker });
  const [wanted] = registry.templatesDue();
  assert.ok(wanted);
  const name = registry.takeTemplate(wanted) ?? '';
  w.devices.addByHand(`${name}-setup`, true);
  w.devices.addByHand(name, false);
  w.procs.kill(maker.pid);
  return name;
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

test('a copy that fails leaves the lane its new simulator and says so, and a template that was used is replaced, but not deleted while it runs', async t => {
  const w = mac(t);
  await take(w, 'a');
  await sweep(w);
  const used = onlyTemplate(w);

  w.devices.failCopy = new DeviceBackendError('No space left on device');
  const full = await take(w, 'b');
  assert.ok(w.devices.all().some(d => d.id === full.device.id));
  assert.match(full.notes.join('\n'), /could not copy agentlane-template-\w+ into agentlane-pool-\w+.*No space left on device/);
  assert.equal(due(w), false, 'a passing failure costs the template');

  w.devices.setBooted(used.id, true);
  w.devices.failCopy = new TemplateUnfit('it has been booted');
  const booted = await take(w, 'c');
  assert.ok(w.devices.all().some(d => d.id === booted.device.id));
  w.devices.failCopy = null;
  assert.deepEqual(await sweep(w), ['made']);
  assert.equal(w.devices.all().find(d => d.id === used.id)?.booted, true, 'a simulator someone is using was deleted');
  await take(w, 'd');
  assert.notEqual(copies(w).at(-1)?.[0], used.id);
});

test('a template is made only once no lane is starting or waiting and none is being made, with room in the pool and the memory budget', async t => {
  const wanted = async (config: Parameters<typeof world>[0], lanes: Partial<LaneRequest>[] = [{}]) => {
    const w = mac(t, config);
    for (const [i, lane] of lanes.entries()) await take(w, `lane-${String(i)}`, lane);
    return w;
  };
  const refuses = async (w: World, why: string) => {
    assert.equal(due(w), false, `${why}: a sweep is started`);
    assert.deepEqual([await sweep(w), templates(w.devices)], [[], []], why);
  };

  const full = await wanted({ poolSize: 2 });
  await take(full, 'second');
  await refuses(full, 'the pool is full');
  const heavy = await wanted({ memoryBudgetMb: 7000 });
  await refuses(heavy, 'the memory budget has no room');

  const starting = await wanted({});
  const start = starting.registry().beginLaneStart();
  await refuses(starting, 'a lane is starting');
  starting.registry().endLaneStart(start);
  assert.equal(due(starting), true);
  const waiting = await wanted({ emulatorPoolSize: 1 }, [{}, { device: { platform: 'android' } }]);
  const waiter = waiting.registry();
  const queued = waiter
    .claim(waiting.request(waiting.procs.owner(), waiting.folder('w'), { device: { platform: 'android' }, waitMs: 60_000 }))
    .catch(() => undefined);
  while (waiting.clock.sleeping === 0) await new Promise(resolve => setImmediate(resolve));
  await refuses(waiting, 'a lane waits for a device');
  await waiting.clock.advance(60_000);
  await queued;

  const two = await wanted({}, [{}, { device: { platform: 'ios', deviceType: 'iPhone 16' } }]);
  const both = await whileMaking(two, async () => {
    assert.equal(due(two), false);
    assert.deepEqual(await sweep(two), [], 'two templates are made at once');
  });
  assert.deepEqual(both, ['made', 'made']);
});

test('what a process that died while it brought a lane up left puts the template off only until a sweep finds it ended', async t => {
  const w = mac(t);
  await take(w, 'a');
  const up = w.procs.spawn();
  w.registry({ self: up }).beginLaneStart();
  assert.deepEqual(await sweep(w), [], 'a template is made beside a lane that is starting');
  w.procs.kill(up.pid);
  await w.clock.advance(4 * 60_000);
  assert.equal(due(w), true);
  assert.deepEqual(await sweep(w), ['made']);
});

test('a claim asks for a template only once its own simulator has booted, and never for a lane it does not boot', async t => {
  const w = mac(t);
  w.devices.onBoot = async () => {
    assert.equal(due(w), false, 'a sweep is started for a template beside a simulator that is booting');
    assert.deepEqual(await sweep(w), [], 'a template is made beside a simulator that is booting');
  };
  const asked: string[][] = [];
  const claim = (folder: string, boot: boolean) =>
    w
      .registry({
        sweepSoon: () => {
          asked.push(running(w));
        },
      })
      .claim(w.request(w.procs.owner(), w.folder(folder), { services: [], boot }));
  await claim('a', false);
  assert.deepEqual(asked, []);
  const { lane } = await claim('b', true);
  assert.deepEqual(asked, [[lane.device?.name]]);
});

test("a template's running simulator is not for a command of any lane, by its UDID, its name or as the booted one", async t => {
  const w = mac(t);
  const { lane, device } = await take(w, 'a', { boot: true });
  const verdict = (command: string) => {
    const { lanes, pool, now } = w.registry().status();
    const ctx = { self: ownerKey(lane.owner), cwd: lane.worktree, lanes, pool, now, worktreeOf: () => lane.worktree };
    const judged = guard(command, {}, { ...ctx, sessionName: () => null });
    return judged.allow ? 'allowed' : judged.reason;
  };
  const open = (target: string) => `xcrun simctl openurl ${target} https://example.com`;
  await whileMaking(w, () => {
    const setup = onlyTemplate(w);
    for (const command of [open('booted'), open(setup.id), open(setup.name), 'xcrun simctl shutdown all']) {
      const said = verdict(command);
      assert.match(said, new RegExp(`held by agentlane itself; simulator ${setup.name} \\(${setup.id}\\)`), command);
      assert.match(said, new RegExp(`aim at your own simulator: ${device.id}`), command);
    }
    assert.equal(verdict(open(device.id)), 'allowed');
    return Promise.resolve();
  });
  assert.equal(verdict(open('booted')), 'allowed', 'its simulator is gone');
});

test('a lane or run that needs the place or the memory of a template being made gets it, and the half-made template goes before the lane has its device', async t => {
  const cases: { why: string; config: Parameters<typeof world>[0]; next: (w: World, first: Lane) => Promise<unknown> }[] = [
    { why: 'the pool', config: { poolSize: 2 }, next: w => take(w, 'b', { boot: true }) },
    { why: 'the memory budget', config: { memoryBudgetMb: 8000 }, next: w => take(w, 'b', { boot: true }) },
    {
      why: 'the memory budget, for an emulator',
      config: { memoryBudgetMb: DEVICE_MEMORY_MB.ios + DEVICE_MEMORY_MB.android },
      next: w => take(w, 'b', { device: { platform: 'android' } }),
    },
    {
      why: 'the pool, for a run',
      config: { poolSize: 2 },
      next: async (w, first) => {
        const { devices } = w.registry().borrow(first, 1);
        assert.equal(devices.length, 1);
        await w.devices.boot(devices[0]?.id ?? '');
      },
    },
  ];
  for (const { why, config, next } of cases) {
    const w = mac(t, config);
    const { lane } = await take(w, 'a', { boot: true });
    const outcome = await whileMaking(w, async () => {
      const making = w.registry().status().pool;
      assert.equal(making.length, 2, `${why}: the template takes no place in the pool`);
      assert.deepEqual(
        templates(w.devices).filter(d => placesByName(w).includes(d.name)),
        [],
        `${why}: a version without templates takes the one being made into the pool once its maker has ended`,
      );
      await next(w, lane);
      assert.equal(running(w).length, 2, `${why}: ${running(w).join(', ')} run at once`);
    });
    assert.deepEqual([outcome, templates(w.devices)], [['given-up'], []], why);
    assert.equal(due(w), false, `${why}: the next try is made at once`);
  }

  const w = mac(t, { poolSize: 3 });
  await take(w, 'a', { boot: true });
  const outcome = await whileMaking(w, async () => {
    await take(w, 'b', { boot: true });
  });
  assert.deepEqual(outcome, ['made'], 'a lane that had room beside it ended the making of a template');

  for (const [runs, ended] of [
    [true, 'made'],
    [false, 'given-up'],
  ] as const) {
    const slim = mac(t, { memoryBudgetMb: 10_000 });
    const { device } = await take(slim, 'a', { boot: true });
    const launchd = slim.procs.spawn();
    slim.registry().countDevice(device.id, { memoryMb: 2000, process: launchd });
    if (!runs) slim.procs.kill(launchd.pid);
    const outcome = await whileMaking(slim, async () => {
      await take(slim, 'b', { boot: true });
    });
    assert.deepEqual(outcome, [ended], `beside a lane whose simulator ${runs ? 'counts 2 GB' : 'was restarted and counts 4 GB'}`);
  }
});

test('a template that gives way keeps its place and its memory until its simulator is gone: the lane or run that wanted them waits or is refused', async t => {
  const cases: { why: string; config: Parameters<typeof world>[0]; next: (w: World, first: Lane) => Promise<unknown> }[] = [
    {
      why: 'the pool',
      config: { poolSize: 2 },
      next: w => assert.rejects(take(w, 'b', { boot: true }), /still to delete .*-setup/),
    },
    {
      why: 'the memory budget, for an emulator',
      config: { memoryBudgetMb: DEVICE_MEMORY_MB.ios + DEVICE_MEMORY_MB.android },
      next: w => assert.rejects(take(w, 'b', { device: { platform: 'android' } }), /no pool emulator is free/),
    },
    {
      why: 'the pool, for a run',
      config: { poolSize: 2 },
      next: (w, first) => {
        const { devices, short } = w.registry().borrow(first, 1);
        assert.deepEqual([devices, short?.limit], [[], 'pool-full']);
        return Promise.resolve();
      },
    },
  ];
  for (const { why, config, next } of cases) {
    const w = mac(t, config);
    const { lane, device } = await take(w, 'a', { boot: true });
    const outcome = await whileMaking(w, async () => {
      w.devices.failDelete = true;
      await next(w, lane);
      const [setup] = templates(w.devices);
      assert.deepEqual(running(w).sort(), [device.name, setup?.name].sort(), why);
      assert.equal(w.registry().status().pool.length, 2, why);
    });
    assert.deepEqual(outcome, ['given-up'], why);
    assert.equal(due(w), true, `${why}: no sweep is started to delete it`);
    await sweep(w);
    assert.equal(due(w), false, `${why}: a sweep is started again at once`);

    const owner = w.procs.owner();
    const waiting = w.registry().claim(w.request(owner, w.folder('c'), { services: [], boot: true, waitMs: 600_000 }));
    while (w.clock.sleeping === 0) await new Promise(resolve => setImmediate(resolve));
    w.devices.failDelete = false;
    await w.clock.advance(3 * 60_000);
    assert.equal(due(w), true, `${why}: the sweep does not try again while a lane waits`);
    await sweep(w);
    assert.deepEqual(templates(w.devices), [], why);
    await w.clock.advance(60_000);
    const { lane: got } = await waiting;
    assert.deepEqual(running(w).sort(), [device.name, got.device?.name].sort(), why);
  }

  const failing = mac(t, { poolSize: 2 });
  await take(failing, 'a');
  failing.devices.failBoot = true;
  failing.devices.failDelete = true;
  assert.deepEqual(await sweep(failing), ['failed']);
  await assert.rejects(take(failing, 'b'), /no pool simulator is free/);
});

test('what a maker that died left is deleted by its pid, with the pool full and where CI is set, and one that lives keeps its own', async t => {
  const w = mac(t, { poolSize: 2 });
  await take(w, 'a');
  dieMaking(w);
  const ci = new FakeDevices(w.devices.dir);
  await w.clock.advance(4 * 60_000);
  assert.equal(due(w), true);
  assert.deepEqual(await sweep(w, ci), []);
  assert.deepEqual(templates(w.devices), []);
  await w.clock.advance(TEMPLATE_PAUSE_MS);

  dieMaking(w);
  await take(w, 'b');
  assert.deepEqual(templates(w.devices), [], 'a lane took the place and left the simulator running');
  assert.deepEqual(copies(w), []);

  const live = mac(t);
  await take(live, 'a');
  const outcome = await whileMaking(live, async () => {
    await live.clock.advance(TEMPLATE_RETRY_MS);
    assert.deepEqual(await sweep(live), []);
    assert.equal(templates(live.devices).length, 1);
  });
  assert.deepEqual(outcome, ['made']);
});

test('a sweep where CI is set, or that a command started as it began, leaves a template to a later one, and is not started for it', async t => {
  const w = mac(t);
  await take(w, 'a');
  const site = { dir: w.dir, clock: w.clock, processes: w.procs };
  assert.equal(
    passBy({ ...site, makesTemplates: false }, () => assert.fail('a sweep was started for a template it does not make')),
    false,
  );
  assert.deepEqual(await sweep(w, new FakeDevices(w.devices.dir)), []);
  assert.deepEqual(await sweep(w, w.devices, false), []);
  assert.equal(w.registry().templates()[0]?.state, 'wanted');
  assert.deepEqual(await sweep(w), ['made']);
});

test("a template of another version or an earlier build isn't copied, and is left to those it is for until nothing has used it for a week", async t => {
  const ways: { why: string; change: (w: World) => void }[] = [
    {
      why: 'another version',
      change: w => {
        const db = new DatabaseSync(databasePath(w.dir));
        db.exec("UPDATE device_templates SET kind = 'of another version'");
        db.close();
      },
    },
    {
      why: 'an earlier build',
      change: w => {
        w.devices.useTemplates('23F80 2');
      },
    },
  ];
  for (const { why, change } of ways) {
    const w = mac(t);
    await take(w, 'a');
    await sweep(w);
    const other = onlyTemplate(w);
    change(w);
    await take(w, 'b');
    assert.deepEqual(copies(w), [], why);
    assert.deepEqual(await sweep(w), ['made'], why);
    const own = templates(w.devices).find(d => d.id !== other.id);
    for (const folder of ['c', 'd']) {
      const { device } = await take(w, folder);
      assert.deepEqual(copies(w).at(-1), [own?.id, device.id], why);
      assert.equal(due(w), false, why);
      assert.deepEqual(await sweep(w), [], `${why}: the two take turns`);
    }
    assert.equal(templates(w.devices).length, 2, why);

    await w.clock.advance(TEMPLATE_UNUSED_MS / 2);
    await take(w, 'e');
    await w.clock.advance(TEMPLATE_UNUSED_MS / 2);
    await sweep(w);
    assert.equal(onlyTemplate(w).id, own?.id, why);
    await w.clock.advance(TEMPLATE_UNUSED_MS);
    await sweep(w);
    assert.equal(onlyTemplate(w).id, own?.id, `${why}: the one lanes here use was deleted`);
    assert.equal(w.registry().staleTemplates().length, 0, `${why}: an unused template keeps starting sweeps`);
  }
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

test('prune deletes a template and what a dead maker left, and keeps one it could not look up, that runs, is being made or that another registry records', async t => {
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
  w.devices.failList = true;
  const unlisted = registry.prunable();
  w.devices.failList = false;
  assert.deepEqual(unlisted.templates, []);
  assert.match(unlisted.kept.find(d => d.name === onlyTemplate(w).name)?.reason ?? '', /could not list the simulators/);

  const { id } = onlyTemplate(w);
  const before = registry.prunable().templates[0];
  w.devices.setBooted(id, true);
  const booted = registry.prunable().templates[0];
  assert.ok(before && booted);
  assert.equal(registry.pruneTemplate(booted).outcome, 'kept');
  assert.equal(registry.templates()[0]?.state, 'ready');
  assert.equal(registry.pruneTemplate(before).outcome, 'kept', 'one booted since the listing was deleted');
  assert.equal(onlyTemplate(w).id, id);
  w.devices.delete(id);

  await take(w, 'b');
  await sweep(w);
  const [listed] = registry.prunable().templates;
  assert.ok(listed);
  assert.equal(registry.pruneTemplate(listed).outcome, 'deleted');
  assert.deepEqual(templates(w.devices), []);

  await take(w, 'c');
  await whileMaking(w, () => {
    const making = registry.prunable();
    assert.deepEqual([making.templates, making.unrecorded], [[], []]);
    assert.match(making.kept.find(d => d.name.startsWith('agentlane-template-'))?.reason ?? '', /a process is making it/);
    assert.deepEqual(listing(other.registry({ devices: { ios: w.devices } })).orphans, []);
    return Promise.resolve();
  });
  const [made] = registry.prunable().templates;
  assert.ok(made);
  registry.pruneTemplate(made);

  await take(w, 'd');
  const name = dieMaking(w);
  const [left] = registry.prunable().templates;
  assert.equal(left?.name, name);
  assert.equal(registry.pruneTemplate(left).outcome, 'deleted');
  assert.deepEqual(templates(w.devices), []);
});
