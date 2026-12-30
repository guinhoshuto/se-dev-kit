// The task-space globals of an `ego-browser nodejs` script, as measured on ego-browser 2.3.1 (2026-12-30, #124): a new
// space in an unknown profile, and `profileId` on a space that already exists (even its own profile's), are errors. Ego
// opens a new space given no profile in one of its own choosing; this stand-in refuses it, so no test passes by that luck.
export const PROFILES = [{id: 'Default', isDefault: true, name: 'Your ego'}, {id: 'Profile 1', isDefault: false, name: 'Second'}];
/**
 * A page's `evaluate` under the rule of Ego's own (2.3.1, 2026-12-30, #126): a second argument given as undefined is an
 * error, which Playwright and a hand-written page would take.
 */
export const egoEvaluate = (evaluate) => async (...args) => {
  if (args.length > 1 && args[1] === undefined) throw new TypeError('page.evaluate argument must be JSON-serializable');
  return evaluate(...args);
};
/**
 * `open` gives the task of a space: its pages and `finish`, which closes the space. `spaces` are the ones already open,
 * and `opened` lists every space asked for, with its profile or `resumed`.
 */
export function egoRuntime(open, {spaces = [], opened = [], ...rest} = {}) {
  return {
    ...rest, spaces, opened,
    profiles: async () => structuredClone(PROFILES),
    listTaskSpaces: async () => structuredClone(spaces),
    taskSpace: async (name, options) => {
      const existing = spaces.some((space) => space.name === name);
      const profileId = options?.profileId;
      if (existing && options !== undefined) throw new Error(`taskSpace profileId only applies when creating a new task space; "${name}" already exists`);
      if (!existing && profileId === undefined) throw new Error('a new task space must name its profile');
      if (!existing && !PROFILES.some(({id}) => id === profileId)) throw new Error('newTaskSpace: Profile not found');
      opened.push([name, existing ? 'resumed' : profileId]);
      if (!existing) spaces.push({name, profileId});
      const task = await open();
      return {...task, finish: async (kept) => {
        await task.finish?.(kept);
        spaces.splice(spaces.findIndex((space) => space.name === name), 1);
      }};
    }
  };
}
