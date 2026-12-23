import type { DeviceBackend, Platform } from '../devices/backend.ts';
import { DeviceRunningError } from '../devices/backend.ts';
import { messageOf } from '../driver/errors.ts';
import { formatAge } from '../registry/format.ts';
import { templateSetupName } from '../registry/paths.ts';
import { UsageError } from '../registry/refusal.ts';
import type { Registry } from '../registry/registry.ts';
import type { TemplateRow } from '../registry/templates.ts';
import { TEMPLATE_RETRY_MS } from '../registry/templates.ts';

export interface TemplateOutcome {
  name: string;
  kind: 'made' | 'failed';
  detail: string;
}

/** Deletes the devices left under a template's name: the template itself unless it runs, and the one it was made on. */
function discard(backend: DeviceBackend, name: string): void {
  for (const device of backend.list()) {
    if (device.name === templateSetupName(name)) backend.delete(device.id);
    if (device.name !== name) continue;
    try {
      backend.delete(device.id, 'refuse');
    } catch (error) {
      if (!(error instanceof DeviceRunningError)) throw error;
    }
  }
}

function outdated(backend: DeviceBackend, template: TemplateRow): boolean {
  const { deviceType, runtime, build } = template.spec;
  try {
    return backend.resolveSpec({ deviceType, runtime }).build !== build;
  } catch (error) {
    return error instanceof UsageError;
  }
}

async function make(backend: DeviceBackend, registry: Registry, due: TemplateRow): Promise<TemplateOutcome | null> {
  const name = registry.takeTemplate(due);
  if (name === null || !backend.templates) return null;
  try {
    if (due.name !== null) discard(backend, due.name);
    const made = await backend.templates.make(name, due.spec);
    if (!registry.finishTemplate(made)) throw new Error('another process took it over');
  } catch (error) {
    const problem = messageOf(error);
    registry.failTemplate(name, problem);
    try {
      discard(backend, name);
    } catch {
      return { name, kind: 'failed', detail: `${problem}; its devices go when it is next made` };
    }
    return { name, kind: 'failed', detail: problem };
  }
  return { name, kind: 'made', detail: `${due.spec.deviceTypeName}, ${due.spec.runtimeName}` };
}

/**
 * Makes the templates that are due, one after another, each by booting one device for as long as a first boot takes. Once
 * one is made, those of runtimes and simulator software this Mac no longer has are deleted.
 */
export async function makeTemplates(
  devices: Partial<Record<Platform, DeviceBackend>>,
  registry: Registry,
  say: (line: string) => void,
): Promise<TemplateOutcome[]> {
  const outcomes: TemplateOutcome[] = [];
  for (const due of registry.templatesDue()) {
    const backend = devices[due.platform];
    if (!backend) continue;
    const outcome = await make(backend, registry, due);
    if (!outcome) continue;
    outcomes.push(outcome);
    if (outcome.kind === 'failed') {
      say(
        `PROBLEM: could not make template ${outcome.name}: ${outcome.detail}; the next try is in ${formatAge(TEMPLATE_RETRY_MS)}`,
      );
      continue;
    }
    say(`made template ${outcome.name} (${outcome.detail}), which new simulators are copied from`);
    for (const old of registry.templates().filter(t => t.state === 'ready' && t.platform === due.platform)) {
      if (old.name === null || !outdated(backend, old) || !registry.forgetTemplate(old.name)) continue;
      discard(backend, old.name);
      say(`deleted template ${old.name}: this Mac no longer has the ${old.spec.runtimeName} it was made with`);
    }
  }
  return outcomes;
}
