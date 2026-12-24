import { listed } from '../registry/format.ts';
import { projectSchema } from './schema.ts';
import type { SchemaProblem } from './validate.ts';

const { phoneApp, website, phoneAppHooks, websiteHooks, hooks } = projectSchema.$defs;
const PHONE_FIELDS = Object.keys(phoneApp.properties).filter(field => !(field in website.properties));
const SITE_FIELDS = Object.keys(website.properties).filter(field => !(field in phoneApp.properties));
const PHONE_HOOKS = Object.keys(phoneAppHooks.properties).filter(hook => !(hook in websiteHooks.properties));
const PROJECT_HOOKS = Object.keys(hooks.properties).filter(hook => !(hook in phoneAppHooks.properties));

const ADD_PLATFORM = 'add "platform": "ios" or "android"';

/** What is wrong with a field under `apps` that the app there can't have; null when the schema's own message says it. */
function misplaced(app: string, field: string, hook: string | undefined, site: string): string | null {
  if (hook !== undefined) {
    if (field !== 'hooks') return null;
    if (PROJECT_HOOKS.includes(hook)) return 'runs once for the whole project, not for one app; move it to the top-level hooks';
    return PHONE_HOOKS.includes(hook)
      ? `is for a phone app, and ${site}; remove it, or ${ADD_PLATFORM} if ${app} is a phone app`
      : null;
  }
  if (field === 'platform') return 'is for a phone app, and an app without it is a website; remove it';
  if (SITE_FIELDS.includes(field))
    return `is for a website, and ${app} has a platform, so it is a phone app; remove it, or list the website as an app of its own`;
  return PHONE_FIELDS.includes(field)
    ? `is for a phone app, and ${site}; ${ADD_PLATFORM} if ${app} is a phone app, or remove ${field}`
    : null;
}

/**
 * The schema's problems, with those under `apps` said in terms of what an app is: a phone app when it has a platform,
 * else a website. A phone app that only lacks its platform gets one problem, not one for each of its fields.
 */
export function explainApps(problems: readonly SchemaProblem[]): SchemaProblem[] {
  const placed = problems.map(problem => {
    const [, app = '', field = '', hook] = /^\/apps\/([^/]+)(?:\/([^/]+))?(?:\/([^/]+))?$/.exec(problem.path) ?? [];
    return { problem, app, field, hook };
  });
  const phoneFieldsOf = (app: string) =>
    placed.flatMap(p =>
      p.app === app && p.hook === undefined && p.field !== 'platform' && PHONE_FIELDS.includes(p.field) && unknown(p.problem)
        ? [p.field]
        : [],
    );
  return placed.flatMap(({ problem, app, field, hook }): SchemaProblem[] => {
    if (problem.path === '/apps' && problem.schemaPath.endsWith('/minProperties')) {
      return [{ ...problem, message: 'lists no app; name at least one, or use app or web instead' }];
    }
    if (app === '') return [problem];
    if (field === '' && problem.schemaPath.endsWith('/propertyNames/pattern')) {
      const message = "can't be an app's name; use lowercase letters, digits and dashes, starting with a letter";
      return [{ ...problem, message }];
    }
    if (!unknown(problem)) return [problem];
    const webNamed = placed.some(p => p.app === app && p.field === 'platform' && unknown(p.problem));
    const fields = webNamed ? [] : phoneFieldsOf(app);
    if (hook === undefined && fields.length > 1 && fields.includes(field)) {
      if (field !== fields[0]) return [];
      const message = `is missing, so ${app} is a website, and ${listed(fields)} are for a phone app; ${ADD_PLATFORM} if ${app} is a phone app, or remove them`;
      return [{ ...problem, path: `/apps/${app}/platform`, message }];
    }
    const message = misplaced(
      app,
      field,
      hook,
      `${app} ${webNamed ? 'names no phone platform' : 'has no platform'}, so it is a website`,
    );
    return [message === null ? problem : { ...problem, message }];
  });
}

function unknown(problem: SchemaProblem): boolean {
  return problem.schemaPath.endsWith('/additionalProperties');
}
