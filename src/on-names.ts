/** What `--on` calls a phone, a browser or an app of a project's `apps`. */
export const ON_NAME_PATTERN = '^[a-z][a-z0-9-]*$';

/** The name that means every phone and browser of a lane. */
export const ALL_ON_NAME = 'all';

/** Names nothing can be given: each platform's, which the platform itself answers to, and the one for all of them. */
export const RESERVED_ON_NAMES: readonly string[] = ['ios', 'android', 'web', ALL_ON_NAME];

/** The names an `--on` or the tools' `on` gives, separated by commas. */
export function namesIn(on: string): string[] {
  return on.split(',').map(name => name.trim());
}
