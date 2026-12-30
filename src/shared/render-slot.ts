// One heavy render at a time on this machine (8 GB of RAM), across repos and sessions.
//
// One implementation for every repo. The source is ~/obsidian/AI/scripts/render-slot.ts; each repo
// keeps a byte-identical copy (background-creator: scripts/render-slot.ts, se-dev-kit:
// src/shared/render-slot.ts), because its build cannot reach the vault. Never edit a copy: edit the
// source and run `python3 ~/obsidian/AI/scripts/render_slot_copias.py --write`; `--check` (and a
// test in each repo) fails while a copy differs. Only node: imports, so it compiles under the
// strictest tsconfig of the two repos.
//
// Command line (HAR-80, 2026-10-08): `node render-slot.ts run -- <cmd> [args]` runs one heavy step
// under the slot, for a repo or a one-off render that does not import this module. It waits in the
// queue, takes the slot named after the command, runs it with RENDER_SLOT_HELD (so a render inside
// runs under the same slot) in a process group of its own, forwards SIGINT, SIGTERM and SIGHUP to that
// whole group, and releases the slot only when the command has exited, however it ends, and, after a
// forwarded signal, only once nothing of its group runs (HAR-166, 2026-10-14: a SIGTERM to the outer
// `run` of an npm script `node -e 0 && render-slot.ts run -- sleep 15` ended npm and its shell, and the
// nested step went on with the slot free). A command that exits by itself gives the slot back at once,
// even with a process it left in the background, once a browser of automation it left is closed (HAR-838, below). It exits with the command's status (128 + the signal
// number when the command died of a signal), 2 on a usage error or a refused command, and 75 when the
// wait gave up. It refuses a .sh script, run directly or through a shell: the slot covers each heavy
// step, never the script that chains them (2026-10-06, a chain held it 50 minutes through light steps).
//
// `node render-slot.ts run --repo <dir> -- <cmd> [args]` (2026-10-31) also guards the worktree the command reads: on
// joining the queue it records the HEAD of <dir> and a hash of what `git status --porcelain` lists there (each path
// with the sha256 of its content, so a second edit to a file already dirty counts too), and with the slot in hand it
// reads them again. Changed: it gives the slot back, runs nothing, exits 2 and says on stderr what changed (the HEAD
// before and after, each path that became dirty, became clean or changed again). Why: on 2026-10-29 a base build
// joined the queue with the worktree clean, the session edited two files of that same worktree while it waited, and
// only the session noticing it kept a before-and-after comparison that proved nothing. A <dir> that is not a git
// worktree is a usage error (2), before the queue.
//
// With the slot in hand, `run` asks the machine check about what the slot does not cover (HAR-32,
// 2026-10-16): `python3 ~/obsidian/AI/scripts/maquina_livre.py --json --fora-da-trava --familia <its pid>`,
// without RENDER_SLOT_HELD (under the slot it names, the check looks only at the disk and at renders
// outside the slot), so the slot counts as its own, and renders outside it, the game, memory and disk
// count. On the answer 3 (busy) it gives the slot back before running anything, says why on stderr (once
// per reason), leaves the slot to the next in the queue for 20 seconds, without a ticket, and asks again
// with `since`, the moment it first came: it never goes ahead of anyone who came before it, and the wait
// limit (4 hours) counts from that moment too, so a machine that stays busy ends the wait with 75. Any
// other answer runs the command: 0 (free) and, with a note on stderr, 4 ("not sure", a sandbox that denies
// ps) and a check that is missing, fails or takes over 60 seconds, so a broken check never keeps a render
// from running. A run under a slot it inherits (RENDER_SLOT_HELD) does not ask: its parent took the slot.
// RENDER_SLOT_CHECK=off skips the check; another value is the program asked in its place, with the same
// arguments (the tests). The check never gets the job's PYTHONPATH, PYTHONHOME or PYTHONUSERBASE: a fake
// one set before `run` once read a 2 GiB disk with 8 GiB free and kept a job giving the slot back for 4 h
// (HAR-437, 2026-11-05). Giving the slot back for the same reason for 30 min (RENDER_SLOT_BUSY_WARN_MS)
// warns once, in the output and by a macOS notification (RENDER_SLOT_NOTIFY: a program given the title
// and the text, or off).
//
// What the command leaves running (HAR-838, 2026-12-26): `run` follows the processes its command starts, looking with `ps` as
// it starts and every 2 seconds, each by its pid and the moment it was born, also once orphaned or in a group of its own. When
// the command ends, however it ends, a browser of automation among them (Chrome for Testing, the headless shell, the Chromium
// of Playwright) that is an orphan, or becomes one within 2 seconds, gets those 2 seconds to close by itself, then SIGTERM and, 3 seconds later, SIGKILL, before the
// slot goes to the next; stderr says what it closed, and the exit status stays the command's. Right before each signal the
// pid must still have the same birth. Anything else is never signalled, only named on stderr: a server left on purpose, a
// browser whose parent still runs (that server's), the user's own Chrome, any other program. What `run` did not see is not
// its command's: a browser born and orphaned between two looks stays, as does everything when `ps` cannot answer or `run`
// itself is killed by SIGKILL. A browser meant to outlive its step goes under a `hold`, not a `run`. Why: Remotion starts
// Chrome in a group of its own and gives it 25 seconds to answer; on 2026-12-24 one that did not stayed as an orphan, the
// machine check took it for a render, and from 18:31 to 19:01 every session's turn was only given back.
//
// `node render-slot.ts run --light-disk -- <cmd> [args]` (2026-12-09, BGC-50) keeps the queue and the whole machine
// check, but asks the check with `--disco-min 0.7` (LIGHT_DISK_MIN_GIB), the harness's floor for light work, in place
// of the 3 GiB a render needs: memory, the game and renders outside the slot count as before, and the disk only below
// 0.7 GiB. It is for a heavy step that writes nothing big, like a repo's full test suite; a render never takes it. It
// combines with --repo, in either order before the `--`; any other option there, or a --repo without its value, is a
// usage error (2), before the queue. Why: on 2026-12-07 the full `npm test` of the background-creator, which writes
// nothing big, waited about 4 h in the queue on the 3 GiB floor, 562 times "below the floor of 3.0 GiB", and gave up;
// run directly with 2.9 GiB free, it passed in about 2 min, 2165 of 2165.
//
// Giving up after the limit (HAR-620, 2026-12-24), `run` and `hold` end with the command that asks again, ready to paste,
// on the last line: the `cd`, the options given and RENDER_SLOT_SINCE=<ms>, the moment it first came. That variable keeps
// the place in the queue, and the limit counts anew from the new start; it leaves the environment as it is read, so a pack
// that takes the slot piece by piece does not go back to it, and the command of `run` never gets it. `vez` never prints it:
// its caller reads its last line. A `run` or a `hold` that cedes does not count, against the limit, the time a product that
// came after it had the turn (ahead in the queue, holding the slot, its baton and the gap after it), and says both: on
// 2026-12-22 a render gave up after 240 minutes that were mostly its own courtesy.
// Whoever imports acquireRenderSlot gets neither unless it asks (`cededApart`, `relaunch`): its limit is time on the clock,
// and its error ends with the hint, which it may add to. The pack of the background-creator (scripts/pack-slot.ts, its issue
// #41) stops ceding when a wait of 30 minutes that cedes reaches its limit: with the ceded time off it, the pack ceded for as
// long as products came, and its own sentence went after the command, on the same line (2026-12-24, before the copy got there).
//
// `node render-slot.ts hold --rotulo <label> --max <minutes>` (HAR-109, 2026-10-09) holds the slot for a
// heavy task that is not one shell command: an E2E driven step by step through an MCP (Chrome, the SE
// Widget Studio), which could only wait for the machine and let another session start a render in the
// middle. It waits in the queue like `run`, takes the slot as the command "hold: <label>", says so on
// stdout with its pid, and keeps it until `node render-slot.ts release --rotulo <label>`, a signal, or
// --max minutes (1 to 240), whichever comes first; then it releases the slot and exits 0 (75 when the
// wait gave up, 2 on a usage error). Run it in the background. A heavy command of the same task runs
// under that slot with RENDER_SLOT_HELD=<hold pid> in its environment, instead of waiting behind it.
// `release` sends SIGTERM to the hold of that label, holding the slot or still in the queue, waits up to
// 10 seconds for it to let go, and exits 0; 1 when no live hold has that label (it never touches the slot
// of anything else).
//
// `node render-slot.ts status` (HAR-167, 2026-10-14) says who holds the slot and who waits in the queue,
// without touching either: for each, the pid, the repo, the command, since when (local time), the id8 of
// the Claude Code session above the pid (the first of its ancestors with a <pid>.json in
// ~/.claude/sessions, the file `sessoes.py --eu` reads) and the last line of the log of the first job band
// entry (~/.claude/watch.json, `watch_job.py add --log`) whose pid is that pid, an ancestor or a
// descendant of it, and the last line of the state file of the first one with `--estado` (THB-28,
// 2026-10-24: the estado.txt of a cadeia_planos.py chain, whose line has the expected end of its step and of
// the chain); "free" when nothing holds it. CLAUDE_CONFIG_DIR moves ~/.claude, as for Claude Code.
// It exits 0. `status --json` (2026-10-23) says the same in one JSON document, for the job band: {free,
// holder, queue}, the holder null when no owner.json names it, each with pid, repo, command, since (ms),
// session and job, the id of the job band entry nearest to the pid (the pid itself, else its nearest
// ancestor, else one under it), and each waiter with its position and whether it was moved.
//
// `node render-slot.ts move --pid <pid> --up|--down` (2026-10-23) changes who takes the slot first, from
// the job band or by hand: it trades the place of that pid's live ticket with the live ticket right ahead
// of it (--up) or right behind it (--down), as the queue paragraph below says. It exits 0 when it moved, 1
// when the pid has no live ticket, is already first (--up) or last (--down), or order.json cannot be
// written, and 2 on a usage error.
//
// Protocol: the slot is the directory ~/.cache/render-slot (RENDER_SLOT_DIR overrides it). Taking it
// is an atomic mkdir; inside, owner.json holds {protocol, pid, repo, command, startedAt}, and `run`
// adds commandPgid, the process group of its command, as soon as it starts it. A slot whose pid is
// gone, and the commandPgid group too when there is one (HAR-166: a `run` killed by SIGKILL leaves its
// command running in that group; without commandPgid, the pid alone decides), or whose startedAt is
// before the last boot (the pid was reused), is taken over,
// under the mutex <slot>.takeover (an atomic mkdir), and only after checking again under it that the
// same dead owner still holds it. Only the owner removes it. A child process started by the owner
// finds RENDER_SLOT_HELD=<owner pid> in its environment and runs under the parent's slot instead of
// waiting for it.
//
// Queue: the waiters take the slot in the order they came (HAR-61, 2026-10-06: a chain of kits gives
// way, between one kit and the next, to whoever was already waiting). A waiter that cannot take the
// slot writes a ticket in <slot>.queue/, named <ms, 15 digits>-<pid, 7 digits>.json so that the names
// sort in arrival order, through a temporary file and a rename, so a reader never sees half of one.
// Only the first live ticket may take a free slot, and a newcomer without a ticket never takes a free
// slot while a live ticket waits. The waiter removes its ticket when it takes the slot, gives up or
// exits (exit, SIGINT, SIGTERM). Each round of waiting touches the ticket: its mtime is the heartbeat.
// A ticket is live while its pid runs, it was written after the last boot and it was touched less
// than a minute ago, so a pid reused after its waiter was killed (SIGKILL) stops holding the queue
// after a minute. A waiter that finds it was itself asleep for longer than that (a sleep of the Mac)
// judges no silence for a minute after it wakes, so the others get to touch their tickets first. Any waiter
// removes the tickets of dead pids, of an earlier boot, or silent for 15 minutes; a waiter whose
// ticket was removed while it still runs writes it again under the same name and keeps its place.
// A waiter's place is when it first came: a waiter that gives the slot back right after taking it (the
// machine got busy meanwhile, as the stills of background-creator checks with the slot in hand, HAR-61)
// asks again with `since`, that first moment, and its ticket takes that place again. A `since` before
// the last boot or after now is ignored.
// The queue sits next to the slot, never inside it, and only orders the takers: the slot is still
// taken by the atomic mkdir, so two holders stay impossible, and a copy older than the queue, which
// ignores the tickets, can only jump it. That is why the queue did not raise PROTOCOL.
//
// Places (2026-10-23): the queue goes in the order of the places, and between the same places, of the
// names. A ticket's place is its arrival, unless <slot>.queue/order.json ({"keys": {<ticket name>: <place,
// in ms>}}) gives it another. Only `move` writes the file, through a temporary file and a rename (of two
// moves at once, the last one stays); the waiters read it every round. A move takes the live tickets in
// order, trades the two, and writes the place of every live ticket in the new order: the places they had,
// in another order, a tie (two tickets of the same ms) made 0.01 ms apart. It drops the keys of dead pids
// and of an earlier boot, and keeps the key of a live pid whose ticket is away, so a waiter that gives the
// slot back and asks again with `since` (the same ticket name) comes back to the place it was moved to; a
// newcomer, whose arrival is now, comes after everyone. A move decides only who takes a free slot next,
// never who holds it, and the wait limit still counts from the arrival. A copy older than the places reads
// order.json as no ticket and the queue in arrival order, so it can only jump it: PROTOCOL stays.
//
// Turns (2026-10-27, HAR-301): a waiter that cedes, a chain of the harness that takes the slot step by step
// (`hold --ceder`, the hold of each round of mutar_copia.py; `run` with RENDER_SLOT_CEDE=1, a step of
// cadeia_planos.py), lets a product job that comes while it waits go first, between two of its steps: the
// step that holds the slot is never cut short. On 2026-10-26 the preview of the Shoji stinger waited 362
// minutes behind 247 holds of mutation (two chains taking turns, a new hold every 1.5 minutes, each taking
// the free slot within 2 seconds) and gave up without a render. Every ticket this copy writes carries
// "fila": 2, and the ticket of a waiter that cedes "cede": true too, as does the owner.json it writes;
// `run` takes RENDER_SLOT_CEDE out of its command's environment, so a test that a chain runs does not cede.
// The turn: the tickets by place, as above; then, front to back, each product ticket ("fila": 2, without
// "cede") goes ahead of the tickets that cede right before it, and stops at the first that does not cede.
// Never a pairwise "product before cede" comparison: with a ticket of an older copy (no "fila") in between
// it is not transitive (P < C, and by place C < O < P), and a sort has no answer. No ticket ever passes one
// that does not cede, so an older copy's ticket has the same tickets ahead of it in the turn as by place: it
// is first in the turn exactly when it is first by place, the order the older copy reads, and the two
// copies never wait for each other. A product's ticket goes away between `maquina_livre.py --esperar`
// (which waits with `vez`) and its `run`. Until 2026-10-27 a waiter that cedes then left a free slot for 30
// seconds after it last saw a live product ticket ahead of it; the review found that this stopped the chain
// while the product could not run: a product that gives its turn back with the memory low comes back within
// 24 s, and a `run` that finds the machine busy gives the slot back for 20 s, so the 30 s renewed themselves
// and the chain made no step for 79 and 84 s in the simulation, and in practice up to the limit of either.
// Now one that cedes leaves a free slot for two short reasons only. The gap: CEDE_GAP_MS (5 s) after the last
// live product ticket ahead of it in the turn went away, the hop of `vez` from one slice of its wait to the
// next and from its turn to its baton. Only ahead: one behind it waits behind an older copy's ticket, which
// waits for this one; and an older copy's ticket, without "fila", starts no gap. The baton: at its turn `vez`
// writes <slot>.queue/baton.json ({protocol, pid, label, at}, through a temporary file and a rename), and
// while a baton written after the last boot is less than BATON_MS (30 s) old, one that cedes leaves the free
// slot to the `run` that follows. The first owner that does not cede to take the slot (that `run`, a `hold`
// without --ceder, any other) removes the baton as it takes it, so the slot never stays free and idle after
// the product's job; anyone removes a baton older than that or from before the boot. A product that will not
// run leaves none: `vez --conferir` that hears "back", and a `run` that gives the slot back with the machine
// busy, which comes back first through its `since`; the chain takes one step meanwhile.
// The second read (BGC-62, 2026-12-26): a waiter reads the queue and only then makes the slot folder, so one that
// cedes and stalls in between, on a loaded machine, took the slot a product had just released to the next one.
// With the folder made it reads the queue again, and gives the slot back for a product ticket ahead of it.
// The limit of the cession (HAR-817, 2026-12-26): a `run` with RENDER_SLOT_CEDE=1 cedes until CEDE_LIMIT_MS (120 min) after
// it first came; then it writes its ticket again without "cede", under the same name, so in the same place, and waits as any
// product: ahead of the ones that cede and of whoever came later. Without it a test that cedes never ran on a full day. Both
// tickets carry "cedeUntil", that moment in ms, which only `status` reads. Every waiter, of an older copy too, reads the
// order in the tickets, so a waiter stops ceding only once its ticket says so: one that ceded while its ticket did not would
// wait for the product that waits for it. `hold --ceder` has no limit, and whoever
// imports acquireRenderSlot has one only when it asks (`cedeLimitMs`): the pack of the background-creator counts its own.
// `node render-slot.ts vez --rotulo <label> [--since <ms>] [--max <minutes>] [--conferir]` waits in the queue
// as a product, as the command "vez: <label>", and takes nothing: once it is the first live ticket and the
// slot is free (or held by its family, RENDER_SLOT_HELD), it prints "Your turn in the render slot queue" on
// stdout. Without --conferir it writes the baton, takes its ticket out and exits 0. With --conferir it keeps
// its ticket beating while its caller decides (the memory floor of maquina_livre.py) and reads one line on
// stdin: "go" or the end of stdin writes the baton, "back" writes none; either takes the ticket out and exits
// 0. It exits 75 at the wait limit (4 hours, or --max minutes, from --since), also with no line by then;
// --since keeps its place, as `run` does when it asks again. `status` and `status --json` say who cedes and
// the baton, and a `move` that would trade a ticket that cedes with one that does not exits 1. The fields
// are optional, and a copy older than the turns reads both tickets as any other, in the order of the places,
// so it can only jump the turn; it reads only ticket names and .tmp files in the queue, so it never sees the
// baton: PROTOCOL stays.
//
// History (2026-10-29): every grant, cession and release of the slot, and every product turn of `vez`, is one line
// of JSON in <slot>.historico/<UTC day>.jsonl, beside the slot and never in it (no copy reads that name, so PROTOCOL
// stays): {hora, evento, pid, rotulo, repo, bilhete, cede, ...}. "toma": the slot taken, with the seconds it waited
// since its arrival (espera_s), and "cedeu": true when it ceded until its limit; "solta": released, with the seconds it was held (segundos); "vez": a product's turn,
// which takes nothing (its `run` takes the slot next); "cede": a waiter that cedes saw a product ticket that came after
// it go ahead in the turn, or left the free slot to a product's baton, once per product pid ("a": its pid and
// command). On 2026-10-27 a gumroad render took 16 minutes as a chain of mutations began, and nothing on disk said
// whether it had waited behind the chain. The history only witnesses: a write that fails is lost, never an error and
// never a wait, and the first write of a process deletes the days older than HISTORY_DAYS (7). `node render-slot.ts
// vez --historico [--horas <n>] [--json]` prints the events of the last n hours (24 by default), in local time.
//
// `protocol` is PROTOCOL below. Raise it whenever a change would let an older copy break the slot of
// a newer one (a new file in the slot, another way to clear the mutex). An owner.json without it was
// written by protocol 1 (the copies before 2026-09-30) and is judged as always. A slot written by a
// newer protocol is never taken over here, even with its pid gone: this copy waits, and says to
// update it.
//
// The takeover mutex is identified by the inode of its directory, never by its path. Right after
// the mkdir its creator creates holder.json ({pid, token}) inside with an exclusive create, reads
// the inode and keeps it, but only when holder.json still holds its token. Any error after the
// mkdir (ENOENT, EEXIST, and EINVAL on APFS when the directory is removed or replaced during the
// create) means the directory at the path is not the one it made: it gives up and waits.
//
// A mutex whose mtime is older than 10 seconds is cleared only when its taker died: while the pid in
// its holder.json still runs (by the rule above for owner.json: a holder.json written before the last
// boot is dead), it stays, however old, so a holder stopped for a while (a sleep of the Mac) keeps
// its mutex. A holder.json naming the clearing process itself is an orphan it left, and a mutex
// without a readable holder.json is judged by its age alone. A live pid that takes nothing over (a
// pid reused after its taker died in the critical section) keeps the mutex until someone removes it
// by hand: a waiter for a dead owner's slot names that pid and the rm of the slot and the mutex. Clearing first claims the mutex with an
// atomic mkdir of <mutex>/clearing, then checks that the path still holds the inode it saw: only
// one process claims a given directory, and a claim that landed in a newer mutex is taken back out
// (rmdir) while that mutex stays at its path. The claimed mutex is removed as below. A claim older
// than 10 seconds (its clearer died) is ignored, and the mutex is removed as below without one. The
// mkdir and rmdir of a claim change the mtime of the mutex, so a dead mutex can wait up to 10 more
// seconds before it is cleared.
//
// Removing a mutex, whether leaving the critical section or clearing it, is never a plain rm of the
// path: rename the path to a unique name (<slot>.takeover.stale-<pid>-<random hex>; a name taken
// already, left by a process that died between the move and the delete, is traded for another, never
// an error), then compare the inode of the moved directory with the inode seen before. The same
// inode: delete it. Another inode (a live mutex someone made in between) is moved back when the path
// is still free, otherwise deleted. Since a clearer leaves a mutex whose holder runs, claims first
// and checks the inode, another inode at the path only follows a clearer that died holding its
// claim. Only then, for a few syscalls, can a live mutex be off its path (so two processes share the
// critical section), and the move back can replace a mutex that was just made and is still an empty
// directory (whose maker then gives up, as above).
import {execFile, spawn, spawnSync, type ChildProcess} from 'node:child_process';
import {createHash, randomBytes} from 'node:crypto';
import {appendFileSync, closeSync, fstatSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, realpathSync, renameSync, rmSync, rmdirSync, statSync, utimesSync, writeFileSync} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

export type SlotOwner = {protocol?: number; pid: number; repo: string; command: string; startedAt: string; commandPgid?: number; cede?: boolean};
export type SlotHandle = {release: () => void; inherited: boolean};
export type SlotOptions = {
  command: string;
  dir?: string;
  repo?: string;
  pollMs?: number;
  waitLimitMs?: number;
  /** false: fail at once with RENDER_SLOT_BUSY when another process holds the slot (`--no-wait`). */
  wait?: boolean;
  log?: (message: string) => void;
  /**
   * When this waiter first came, in ms since the epoch: its place in the queue, kept by a waiter that
   * gave the slot back and asks again. Before the last boot or after now, it is ignored. Default: now.
   */
  since?: number;
  /** A chain of the harness (HAR-301): a product ticket that comes while it waits goes ahead of it. */
  cede?: boolean;
  /**
   * How long it cedes, from when it first came (`run`, HAR-817): then its ticket stops ceding, in the same place. Default:
   * with no end (`hold --ceder`, and whoever imports acquireRenderSlot and counts a limit of its own).
   */
  cedeLimitMs?: number;
  /** How long one that cedes leaves a free slot after it last saw a product ticket ahead. Default: CEDE_GAP_MS. */
  cedeGapMs?: number;
  /** How long a product's baton keeps one that cedes off the free slot. Default: BATON_MS. */
  batonMs?: number;
  /** false (`vez`): at its turn, with the slot free, it leaves the queue without taking the slot. */
  take?: boolean;
  /**
   * With take false (`vez`, HAR-726): at its turn its ticket stays in the queue, written then if it had none, and its
   * caller takes it out once the baton is in or the turn given back.
   */
  keepTicket?: boolean;
  /**
   * `hold --ceder --na-hora` (HAR-336): while it holds the slot, a live product ticket in the queue makes it let go at
   * once, instead of at the end of the round of mutation it covers. Never with `run`: that step is cut short by nobody.
   */
  atOnce?: boolean;
  /** How often a hold that cedes at once looks at the queue while it holds. Default: AT_ONCE_CHECK_MS. */
  atOnceCheckMs?: number;
  /**
   * true (`run` and `hold`, HAR-620): the turns it cedes to products do not count against waitLimitMs. Default: they do, for
   * whoever imports acquireRenderSlot and counts on the clock to stop ceding.
   */
  cededApart?: boolean;
  /** The command that asks for the slot again (`run` and `hold`): at the limit, the error carries its line. Default: none. */
  relaunch?: string[];
  /** What `run` keeps of its cessions from one acquire to the next, as it gives the slot back and asks again. */
  cession?: Cession;
};
/**
 * The turns one that cedes gave to products (HAR-620): since when it waits, how long those turns took (with `cededApart`,
 * off its limit; else always 0), the pids it ceded to, and the pids that were ahead of it by place, whose holds are no cession;
 * and whether it stopped ceding, at cedeLimitMs (HAR-817).
 */
export type Cession = {from: number; ms: number; to: Set<number>; ahead: Set<number>; stopped?: boolean};

export const HELD_ENV = 'RENDER_SLOT_HELD';
/** `run` cedes its turn with RENDER_SLOT_CEDE=1 in its environment (HAR-301), and takes it out of its command's. */
export const CEDE_ENV = 'RENDER_SLOT_CEDE';
/**
 * How long a `run` with RENDER_SLOT_CEDE=1 cedes, from when it first came (HAR-817): 120 minutes since 2026-12-29, 90 from
 * 2026-12-26. Measured on the queue of 2026-12-27 09:20 to 2026-12-29 09:30, with the six repos ceding: 67 of 285 product
 * renders waited an hour or more. The replay of that queue gives 101 without the cession, 56 at 90 minutes and 26 at 120,
 * while the waits of its 114 tests and mutations add up to 147 h at 90 and 169 h at 120. Over the 7 days to 2026-12-29 the
 * renders that wait an hour or more are 185 at 90 and 122 at 120. RENDER_SLOT_CEDE_LIMIT_MS changes it (tests).
 */
export const CEDE_LIMIT_MS = 120 * 60_000;
const cedeLimitMs = () => {
  const own = Number(process.env.RENDER_SLOT_CEDE_LIMIT_MS);
  return Number.isFinite(own) && own >= 0 && (process.env.RENDER_SLOT_CEDE_LIMIT_MS ?? '') !== '' ? own : CEDE_LIMIT_MS;
};
/** The place in the queue of whoever gave up and asks again (HAR-620): when it first came, in ms since the epoch. */
export const SINCE_ENV = 'RENDER_SLOT_SINCE';
/**
 * How long one that cedes leaves a free slot after a product ticket ahead went away (HAR-301): the hop of `vez`
 * from one slice of its wait to the next, and from its turn to its baton. Never the 20 s of a busy `run`.
 */
export const CEDE_GAP_MS = 5_000;
/** How long the baton of `vez` keeps one that cedes off the free slot (HAR-301): from `vez` to its `run`, with room. */
export const BATON_MS = 30_000;
/**
 * How often `hold --ceder --na-hora` looks for a product ticket while it holds (HAR-336, 2026-11-18): the e2e, the
 * render and the step of seconds of a product wait at most this long behind a hold of mutation, not its whole round.
 */
export const AT_ONCE_CHECK_MS = 1_000;
/** The baton, in the queue directory: a name an older copy's readQueue never reads. */
const BATON_FILE = 'baton.json';
/** The "fila" of every ticket this copy writes: a product ticket with it goes ahead of the ones that cede. */
const FILA = 2;
/** The protocol this copy writes and understands; see the top of this file. */
export const PROTOCOL = 2;
const POLL_MS = 2000;
/** Long enough to wait out a whole kit of a pack chain (about 2.4 hours in 2026-10), which then gives way. */
const WAIT_LIMIT_MS = 4 * 60 * 60 * 1000;
/** How long `run` leaves the slot to the next in the queue when the machine is busy outside it (HAR-32). */
const BUSY_BACKOFF_MS = 20_000;
/** The job's Python variables the machine check never gets (HAR-437): they would make it read another machine. */
const CHECK_ENV_DROPPED = ['PYTHONPATH', 'PYTHONHOME', 'PYTHONUSERBASE'] as const;
/**
 * How long `run` gives the slot back for the same reason before it warns, once, outside its own output (HAR-437):
 * the log line alone reached nobody while the session slept. RENDER_SLOT_BUSY_WARN_MS changes it (tests).
 */
const BUSY_WARN_MS = 30 * 60 * 1000;
const busyWarnMs = () => {
  const own = Number(process.env.RENDER_SLOT_BUSY_WARN_MS);
  return Number.isFinite(own) && own >= 0 && process.env.RENDER_SLOT_BUSY_WARN_MS !== '' ? own : BUSY_WARN_MS;
};

/**
 * The warning that reaches whoever is not reading the job's output: a macOS notification, or RENDER_SLOT_NOTIFY (a
 * program, given the title and the text; `off` for none). Best effort: a missing notifier never stops `run`.
 */
const notifyBusy = (title: string, text: string) => {
  const own = process.env.RENDER_SLOT_NOTIFY ?? '';
  if (own === 'off') return;
  const [program, args] = own === ''
    ? ['osascript', ['-e', `display notification ${JSON.stringify(text)} with title ${JSON.stringify(title)}`]]
    : [own, [title, text]];
  try { spawnSync(program, args, {stdio: 'ignore', timeout: 10_000}); } catch { /* best effort */ }
};
/** A machine check that takes longer than this tells nothing, and `run` goes on without it. */
const CHECK_TIMEOUT_MS = 60_000;
/** A ticket not touched for this long stops counting: its waiter is stuck, or its pid was reused. */
const TICKET_FRESH_MS = 60_000;
/** A ticket silent for this long is removed; a waiter that still runs writes it again in its place. */
const TICKET_FORGET_MS = 15 * 60_000;
const TICKET_NAME = /^(\d{15})-(\d{7})\.json$/;
/** The places that `move` gave to tickets, in the queue folder (see the top of this file). */
const ORDER_FILE = 'order.json';
/** How far apart a move sets two tickets that had the same place, in ms. */
const PLACE_STEP_MS = 0.01;
const MOVE_USAGE = 'Usage: render-slot move --pid <pid> --up|--down; the pid is one that `status` lists in the queue.';
/** An owner.json still missing after this long means its writer died between mkdir and write. */
const UNWRITTEN_GRACE_MS = 10_000;
const OWNER_FILE = 'owner.json';
/**
 * The manual way out when no render is running and the slot stays held; with `mutexPid`, the pid
 * of an old takeover mutex that still runs and blocks the takeover of a dead owner's slot.
 */
const STUCK_HINT = (dir: string, mutexPid: number | null = null) => (mutexPid === null
  ? `If no render is running, remove the slot by hand: rm -r ${dir}`
  : `If pid ${mutexPid} is not a render taking over this slot, remove the slot and its takeover mutex by hand: rm -r ${dir} ${dir}.takeover`);

/** A render slot refusal: `code` names it (RENDER_SLOT_BUSY, RENDER_SLOT_TIMEOUT), `hint` is the way out. */
export class RenderSlotError extends Error {
  readonly code: string;
  readonly detail: string;
  readonly hint: string;
  /** The command that asks again in the same place, for whoever gave `relaunch` and reached the limit (HAR-620): never in the message. */
  readonly relaunch: string | null;

  constructor(code: string, detail: string, hint: string, relaunch: string | null = null) {
    super(`${detail} ${hint}`);
    this.name = 'RenderSlotError';
    this.code = code;
    this.detail = detail;
    this.hint = hint;
    this.relaunch = relaunch;
  }
}

// HAR-350 (2026-10-29): with the disk full, the mkdir of the slot threw ENOSPC, which only EEXIST was handled for, and a
// detached run waiting in the queue died with a stack trace, its command never run.
const DISK_FULL = new Set(['ENOSPC', 'EDQUOT']);
const DISK_FULL_HINT = 'Free some disk and run again; python3 ~/obsidian/AI/scripts/maquina_livre.py says how much is free.';
/** ENOSPC or EDQUOT, raw or as RENDER_SLOT_DISK_FULL: the disk is full, not a bug of the slot. */
export const diskFull = (error: unknown) => (error instanceof RenderSlotError
  ? error.code === 'RENDER_SLOT_DISK_FULL'
  : DISK_FULL.has((error as NodeJS.ErrnoException | undefined)?.code ?? ''));
const diskFullError = (error: unknown) => (error instanceof RenderSlotError ? error : new RenderSlotError('RENDER_SLOT_DISK_FULL',
  `The disk is full: the render slot could not write ${(error as NodeJS.ErrnoException).path ?? 'its files'} (${(error as NodeJS.ErrnoException).code}).`, DISK_FULL_HINT));

/** The name of the package whose folder holds the working directory, else the folder's name. */
export const defaultRepo = (from = process.cwd()) => {
  for (let dir = from; ; dir = path.dirname(dir)) {
    try {
      const {name} = JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')) as {name?: unknown};
      if (typeof name === 'string' && name) return name;
    } catch { /* no package.json here */ }
    if (path.dirname(dir) === dir) return path.basename(from);
  }
};

export const slotDir = () => process.env.RENDER_SLOT_DIR || path.join(os.homedir(), '.cache', 'render-slot');

/** What `npm run <script> -- <args>` looks like for the waiting message. */
export const currentCommand = () => {
  const args = process.argv.slice(2).join(' ');
  const script = process.env.npm_lifecycle_event;
  const base = script ? `npm run ${script}` : path.basename(process.argv[1] ?? 'node');
  return (args ? `${base}${script ? ' --' : ''} ${args}` : base).slice(0, 200);
};

/** `text` as one word of the shell, quoted only when it needs it. */
const shellWord = (text: string) => (/^[\w@%+=:,./-]+$/.test(text) ? text : `'${text.replaceAll("'", `'\\''`)}'`);

/** The command that asks again in the place of `since`, in this folder, with the variables of the slot it was given. */
const relaunchLine = (since: number, words: string[]) => {
  const dir = process.env.RENDER_SLOT_DIR;
  // `run` reads the mark of a chain that cedes from its environment; a hold says --ceder.
  const cede = process.env[CEDE_ENV] === '1';
  return [`cd ${shellWord(process.cwd())} &&`, ...(dir ? [`RENDER_SLOT_DIR=${shellWord(dir)}`] : []), `${SINCE_ENV}=${Math.floor(since)}`,
    ...(cede ? [`${CEDE_ENV}=1`] : []), ...words.map(shellWord)].join(' ');
};

/** RENDER_SLOT_SINCE, which leaves the environment as it is read; undefined without it or when it is no moment to keep. */
const takeSince = () => {
  const asked = process.env[SINCE_ENV];
  delete process.env[SINCE_ENV];
  const at = asked === undefined || asked.trim() === '' ? NaN : Number(asked);
  return at >= bootTimeMs() && at <= Date.now() ? at : undefined;
};

const alive = (pid: number) => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

/** The boot time in the `{ sec = 1791383599, usec = 388610 } Wed Oct  7 10:33:19 2026` of `sysctl -n kern.boottime`. */
export const parseSysctlBoot = (out: string): number | null => {
  const match = /sec = (\d+), usec = (\d+)/.exec(out);
  return match ? Number(match[1]) * 1000 + Math.floor(Number(match[2]) / 1000) : null;
};

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/**
 * The boot time in the `system boot  Oct  7 10:33` of `LC_ALL=C who -b`: local time, to the minute (floored,
 * so never after the boot), in the last 12 months up to `now`, as `who` prints no year.
 */
export const parseWhoBoot = (out: string, now = Date.now()): number | null => {
  const [, name = '', day = '', hour = '', minute = ''] = /system boot\s+([A-Z][a-z]{2})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})/.exec(out) ?? [];
  const month = MONTHS.indexOf(name);
  if (month < 0) return null;
  const year = new Date(now).getFullYear();
  const at = (y: number) => new Date(y, month, Number(day), Number(hour), Number(minute)).getTime();
  return at(year) <= now ? at(year) : at(year - 1);
};

const readBoot = (file: string, args: string[], parse: (out: string) => number | null) => {
  const result = spawnSync(file, args, {encoding: 'utf8', timeout: 5_000, env: {...process.env, LC_ALL: 'C'}});
  return result.status === 0 ? parse(result.stdout) : null;
};

let bootReserve: number | undefined;

/**
 * When this machine booted, in ms since the epoch. In the Codex sandbox, os.uptime() throws EPERM (HAR-68,
 * 2026-10-16: its seatbelt denies the kern.boottime sysctl, and every render-slot call died on it); then the
 * boot comes from `sysctl -n kern.boottime` (the same sysctl, for a sandbox that denies only libuv), else from
 * `who -b` (it reads utmpx, which that sandbox lets through), read once per process. With neither, it is 0:
 * nothing counts as from before the boot, and a slot or a ticket is judged by its pid alone, as before the
 * boot check, so the slot still keeps one render at a time.
 */
const bootTimeMs = () => {
  try {
    return Date.now() - os.uptime() * 1000;
  } catch {
    bootReserve ??= readBoot('/usr/sbin/sysctl', ['-n', 'kern.boottime'], parseSysctlBoot)
      ?? readBoot('/usr/bin/who', ['-b'], parseWhoBoot) ?? 0;
    return bootReserve;
  }
};

/** Whether a process of the group `pgid` still runs (EPERM counts as running). */
const groupAlive = (pgid: number) => {
  try { process.kill(-pgid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};

/**
 * Whether the owner still runs: its pid or, under `run`, the process group of its command (HAR-166: a
 * `run` killed by SIGKILL leaves its command running there). A slot written before the last boot is
 * dead even when its pid is alive again: after a reboot the pid belongs to another process (EPERM
 * counts as alive).
 */
const ownerAlive = (owner: SlotOwner) => !(Date.parse(owner.startedAt) < bootTimeMs())
  && (alive(owner.pid) || (typeof owner.commandPgid === 'number' && owner.commandPgid > 1 && groupAlive(owner.commandPgid)));

const readOwner = (dir: string): SlotOwner | null => {
  try {
    const owner = JSON.parse(readFileSync(path.join(dir, OWNER_FILE), 'utf8')) as SlotOwner;
    return Number.isInteger(owner.pid) && owner.pid > 0 ? owner : null;
  } catch {
    return null;
  }
};

const ageMs = (dir: string) => {
  try { return Date.now() - statSync(dir).mtimeMs; } catch { return 0; }
};

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** Whether `dir` is held by a dead owner (or by a writer that died before writing owner.json). */
/** Whether the owner was written by a newer protocol than this copy's, which never takes it over. */
const newerProtocol = (owner: SlotOwner | null) => typeof owner?.protocol === 'number' && owner.protocol > PROTOCOL;

const isStale = (dir: string, owner: SlotOwner | null) => {
  if (newerProtocol(owner)) return false;
  return owner ? !ownerAlive(owner) : ageMs(dir) > UNWRITTEN_GRACE_MS;
};

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException).code;

const inodeOf = (target: string) => {
  try { return statSync(target).ino; } catch { return null; }
};

/** What a process saw at a takeover mutex path: which directory (inode) and how old it was. */
export type MutexSighting = {ino: number; ageMs: number};

export const sightMutex = (mutex: string): MutexSighting | null => {
  try {
    const stats = statSync(mutex);
    return {ino: stats.ino, ageMs: Date.now() - stats.mtimeMs};
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
};

const HOLDER_FILE = 'holder.json';
const CLAIM_DIR = 'clearing';

/**
 * The inode of the mutex at the path while its holder.json holds `token`, else null. Any error
 * (the path gone or replaced, holder.json not written yet) counts as "not this process's mutex".
 */
export const ownMutexInode = (mutex: string, token: string): number | null => {
  try {
    const {ino} = statSync(mutex);
    return (JSON.parse(readFileSync(path.join(mutex, HOLDER_FILE), 'utf8')) as {token?: unknown}).token === token ? ino : null;
  } catch {
    return null;
  }
};

/**
 * Marks the directory just made at `mutex` as this process's: holder.json created exclusively, then
 * read back. Its inode, or null when the directory at the path is not the one made here; any error
 * counts as that, never as a crash (APFS answers EINVAL when the directory goes during the create).
 */
export const markMutex = (mutex: string): number | null => {
  const token = `${process.pid}-${Date.now()}-${Math.random()}`;
  try {
    writeFileSync(path.join(mutex, HOLDER_FILE), `${JSON.stringify({pid: process.pid, token})}\n`, {flag: 'wx'});
  } catch {
    return null;
  }
  return ownMutexInode(mutex, token);
};

/**
 * Takes the takeover mutex: an atomic mkdir, then markMutex, whose inode the caller keeps. Null when
 * another process holds it, or when the directory at the path is no longer the one made here (an
 * orphan left by that is cleared after the grace).
 */
export const takeMutex = (mutex: string): number | null => {
  try {
    mkdirSync(mutex);
  } catch (error) {
    if (errorCode(error) === 'EEXIST') return null;
    throw error;
  }
  return markMutex(mutex);
};

/**
 * A name to move a mutex aside to. The random part never repeats across processes: a directory
 * left by a process that died between the move and the delete does not collide with a later
 * process that got the same pid.
 */
export const asideName = (mutex: string) => `${mutex}.stale-${process.pid}-${randomBytes(8).toString('hex')}`;
const ASIDE_TRIES = 3;
/** What rename answers when its target name is already taken by a directory or a file. */
const NAME_TAKEN = new Set(['ENOTEMPTY', 'EEXIST', 'ENOTDIR', 'EISDIR']);

/**
 * Deletes a mutex directory moved aside. A clearer whose path lookup ran before the move can still
 * create its claim inside while the delete runs (ENOTEMPTY): the delete walks the directory again,
 * and a leftover is only a stray directory next to the mutex, never a reason to fail the render.
 */
const discardAside = (aside: string) => {
  try { rmSync(aside, {recursive: true, force: true, maxRetries: 5, retryDelay: 1}); } catch { /* left as a stray directory */ }
};

/**
 * Removes the mutex directory whose inode is `ino`, and never another one: the path is renamed to a
 * unique name first, and the moved directory is deleted only when its inode is `ino`. A live mutex
 * moved by mistake goes back when the path is still free. When that can happen is at the top of
 * this file. On a file system that reuses an inode at once (not APFS), a recreated mutex can match.
 * A name already taken is replaced by another; when every try is taken, the mutex stays and the
 * answer is false, never an error.
 */
const removeMutexIfSame = (mutex: string, ino: number, nameAside = asideName) => {
  let aside: string | null = null;
  for (let tries = 0; aside === null && tries < ASIDE_TRIES; tries += 1) {
    const candidate = nameAside(mutex);
    try {
      renameSync(mutex, candidate);
      aside = candidate;
    } catch (error) {
      const code = errorCode(error);
      if (code === 'ENOENT') return false;
      if (!NAME_TAKEN.has(code ?? '')) throw error;
    }
  }
  if (aside === null) return false;
  if (inodeOf(aside) === ino) {
    discardAside(aside);
    return true;
  }
  try {
    renameSync(aside, mutex);
  } catch (error) {
    const code = errorCode(error);
    if (code !== 'ENOTEMPTY' && code !== 'EEXIST') throw error;
    // The path holds a newer mutex: the holder of the one moved here never removes that newer one.
    discardAside(aside);
  }
  return false;
};

/** Leaves the critical section: removes the mutex only while the one at the path is still this one. */
export const releaseMutex = (mutex: string, ino: number, nameAside = asideName) => removeMutexIfSame(mutex, ino, nameAside);

/**
 * The pid in the holder.json at the mutex path while it still runs, by the rule of ownerAlive: a
 * holder.json written before the last boot is dead. Null when holder.json is unreadable (age alone
 * decides then) and when it names this process: a process clears a mutex only while it holds none,
 * so its own holder.json there is an orphan it left (a mutex it gave up on or failed to move).
 */
const runningHolder = (mutex: string): number | null => {
  const file = path.join(mutex, HOLDER_FILE);
  try {
    const {pid} = JSON.parse(readFileSync(file, 'utf8')) as {pid?: unknown};
    if (typeof pid !== 'number' || !Number.isInteger(pid) || pid <= 0 || pid === process.pid) return null;
    return !(statSync(file).mtimeMs < bootTimeMs()) && alive(pid) ? pid : null;
  } catch {
    return null;
  }
};

/** The pid of a takeover mutex older than the grace whose holder still runs, which no clearer removes. */
const blockingMutexHolder = (mutex: string) => {
  const seen = sightMutex(mutex);
  return seen !== null && seen.ageMs > UNWRITTEN_GRACE_MS ? runningHolder(mutex) : null;
};

/**
 * Clears a mutex left by a taker that died, given what was seen at its path: nothing when the
 * sighting is not older than the grace, and only the directory seen, never one made after it. The
 * directory is claimed first (<mutex>/clearing), so one clearer removes it and the others, even
 * those whose claim lands in a newer mutex, leave the path alone. True when this process removed it.
 */
export const clearStaleMutex = (mutex: string, seen: MutexSighting) => {
  if (seen.ageMs <= UNWRITTEN_GRACE_MS) return false;
  // Old but held by a process that still runs (stopped for a while, as in a sleep of the Mac).
  if (runningHolder(mutex) !== null) return false;
  const claim = path.join(mutex, CLAIM_DIR);
  try {
    mkdirSync(claim);
  } catch (error) {
    // Gone (ENOENT), or claimed by another clearer, which is left alone until its claim is older
    // than the grace (that clearer died).
    if (errorCode(error) !== 'EEXIST' || ageMs(claim) <= UNWRITTEN_GRACE_MS) return false;
    return removeMutexIfSame(mutex, seen.ino);
  }
  if (inodeOf(mutex) !== seen.ino) {
    // The claim landed in a newer mutex: take it back out and leave that mutex at its path.
    try { rmdirSync(claim); } catch { /* its holder removed the mutex already */ }
    return false;
  }
  return removeMutexIfSame(mutex, seen.ino);
};

/**
 * Removes a dead owner's slot under the takeover mutex, after checking again that the same dead
 * owner still holds it: a slot someone took in between is never touched. False when another
 * process is taking it over now. A mutex left by a taker that died is cleared after the grace.
 */
const takeOverStale = (dir: string, stalePid: number | null) => {
  const mutex = `${dir}.takeover`;
  const ino = takeMutex(mutex);
  if (ino === null) {
    const seen = sightMutex(mutex);
    return seen === null || clearStaleMutex(mutex, seen);
  }
  try {
    const owner = readOwner(dir);
    if ((owner?.pid ?? null) === stalePid && isStale(dir, owner)) rmSync(dir, {recursive: true, force: true});
  } finally {
    releaseMutex(mutex, ino);
  }
  return true;
};

/**
 * Takes the slot away in one step for every reader, then deletes it (BGC-36, 2026-10-17): a recursive rm of
 * the slot itself unlinks owner.json before the directory, and a waiter that looked in between logged a slot
 * "still writing its owner file" that was only being released (the second wait message, with the machine full).
 */
const removeSlotDir = (dir: string) => {
  const gone = `${dir}.released-${process.pid}-${Date.now()}`;
  try {
    renameSync(dir, gone);
  } catch {
    rmSync(dir, {recursive: true, force: true});
    return;
  }
  rmSync(gone, {recursive: true, force: true});
};

/** The folder of the slot's history, beside the slot: one JSONL file a day (UTC). */
export const historyDir = (dir = slotDir()) => `${dir}.historico`;
const HISTORY_DAYS = 7;
const HISTORY_FILE = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;
const DAY_MS = 24 * 60 * 60 * 1000;
const historyDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
/** The history folders this process has pruned already: once per process is enough. */
const prunedHistories = new Set<string>();
export type SlotEvent = {hora: string; evento: 'toma' | 'solta' | 'vez' | 'cede'; pid: number; rotulo: string; repo?: string; bilhete?: string | null; cede?: boolean; cedeu?: boolean; espera_s?: number; segundos?: number; a?: {pid: number; rotulo: string}};

/** Appends one event to the slot's history. It never throws: a lost line is better than a slot that fails or waits. */
export const recordSlotEvent = (dir: string, event: Omit<SlotEvent, 'hora'>, now = Date.now()) => {
  try {
    const history = historyDir(dir);
    mkdirSync(history, {recursive: true});
    appendFileSync(path.join(history, `${historyDay(now)}.jsonl`), `${JSON.stringify({hora: new Date(now).toISOString(), ...event})}\n`);
    if (prunedHistories.has(history)) return;
    prunedHistories.add(history);
    const oldest = historyDay(now - HISTORY_DAYS * DAY_MS);
    for (const name of readdirSync(history)) {
      const day = HISTORY_FILE.exec(name)?.[1];
      if (day !== undefined && day < oldest) rmSync(path.join(history, name), {force: true});
    }
  } catch {
    // The history never stops the slot: the line is lost, and the slot goes on.
  }
};

/** The events of the slot's history from `sinceMs` on, oldest first; a line that does not parse is skipped. */
export const slotHistory = (dir = slotDir(), sinceMs = Date.now() - DAY_MS): SlotEvent[] => {
  const history = historyDir(dir);
  let names: string[];
  try { names = readdirSync(history).sort(); } catch { return []; }
  const first = historyDay(sinceMs);
  const events: SlotEvent[] = [];
  for (const name of names) {
    const day = HISTORY_FILE.exec(name)?.[1];
    if (day === undefined || day < first) continue;
    let text: string;
    try { text = readFileSync(path.join(history, name), 'utf8'); } catch { continue; }
    for (const line of text.split('\n')) {
      if (line.trim() === '') continue;
      try {
        const event = JSON.parse(line) as SlotEvent;
        if (Date.parse(event.hora) >= sinceMs) events.push(event);
      } catch {
        // A line cut short by a crash.
      }
    }
  }
  return events.sort((a, b) => Date.parse(a.hora) - Date.parse(b.hora));
};

/** "2026-10-29 01:02:03", in the local time of this machine. */
const localTime = (ms: number) => new Date(ms - new Date(ms).getTimezoneOffset() * 60_000).toISOString().slice(0, 19).replace('T', ' ');

/** `render-slot vez --historico`: one line per event, oldest first, in local time. */
export const historyText = (events: SlotEvent[], hours: number) => {
  if (events.length === 0) return `No grant, cession or release of the render slot in the last ${hours} h.`;
  return events.map((event) => {
    const extra = event.evento === 'solta' ? `, held ${event.segundos ?? 0} s`
      : event.evento === 'cede' ? `, to pid ${event.a?.pid} (${event.a?.rotulo})`
        : `, waited ${event.espera_s ?? 0} s`;
    return `${localTime(Date.parse(event.hora))}  ${event.evento.padEnd(5)}  pid ${event.pid} (${event.repo ?? '?'}: ${event.rotulo})${event.cede === true ? ', cedes' : ''}${extra}`;
  }).join('\n');
};

/** Removes the slot only when this process owns it. */
export const releaseRenderSlot = (dir = slotDir()) => {
  const owner = readOwner(dir);
  if (owner === null || owner.pid !== process.pid) return false;
  removeSlotDir(dir);
  if (process.env[HELD_ENV] === String(process.pid)) delete process.env[HELD_ENV];
  recordSlotEvent(dir, {evento: 'solta', pid: process.pid, rotulo: owner.command, repo: owner.repo, cede: owner.cede === true, segundos: Math.round((Date.now() - Date.parse(owner.startedAt)) / 1000)});
  return true;
};

const noopHandle = (): SlotHandle => ({release: () => {}, inherited: true});

export const describeSlotHolder = (owner: SlotOwner | null) => {
  if (!owner) return 'held by a process that is still writing its owner file';
  const held = `held by pid ${owner.pid} (${owner.repo}: ${owner.command}) since ${owner.startedAt}`;
  return newerProtocol(owner)
    ? `${held}, written by render-slot protocol ${owner.protocol} while this copy speaks ${PROTOCOL}: update this copy from ~/obsidian/AI/scripts/render-slot.ts`
    : held;
};

const exists = (dir: string) => {
  try { statSync(dir); return true; } catch { return false; }
};

/** Who holds the slot, when a live process does: undefined when it is free or stale (the next taker takes it over). */
export const renderSlotHolder = (dir = slotDir()): {owner: SlotOwner | null} | undefined => {
  if (!exists(dir)) return undefined;
  const owner = readOwner(dir);
  return isStale(dir, owner) ? undefined : {owner};
};

/** The folder of the queue of waiters, next to the slot (see the top of this file). */
export const queueDir = (dir = slotDir()) => `${dir}.queue`;

/**
 * A waiter in the queue: arrival in ms since the epoch, its place in the queue (the arrival, unless a
 * move gave it another), how long its ticket has gone untouched, and until when it cedes, or ceded (null: with no limit).
 */
export type QueueTicket = {name: string; pid: number; enqueuedAt: number; place: number; repo: string; command: string; silentMs: number; cede: boolean; cedeUntil?: number | null; fila: number | null};

const ticketName = (at: number, pid: number) => `${String(at).padStart(15, '0')}-${String(pid).padStart(7, '0')}.json`;

const removeQuietly = (file: string) => {
  try { rmSync(file, {force: true}); } catch { /* left for the next waiter to judge */ }
};

/** The places that moves gave, by ticket name; empty without order.json or when it cannot be read. */
const readOrder = (queue: string) => {
  const order = new Map<string, number>();
  let keys: unknown;
  try { keys = (JSON.parse(readFileSync(path.join(queue, ORDER_FILE), 'utf8')) as {keys?: unknown} | null)?.keys; } catch { return order; }
  if (typeof keys !== 'object' || keys === null) return order;
  for (const [name, place] of Object.entries(keys)) {
    if (TICKET_NAME.test(name) && typeof place === 'number' && Number.isFinite(place)) order.set(name, place);
  }
  return order;
};

/** A ticket's place: the one order.json gives it, else its arrival. */
const placeOf = (name: string, order: Map<string, number>) => order.get(name) ?? Number(name.slice(0, 15));

/** The order of the queue: by place, and by name between the same places. */
const byPlace = (a: {name: string; place: number}, b: {name: string; place: number}) =>
  a.place - b.place || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);

/** The tickets in queue order, the temporary files that dead writers left over 15 minutes ago, and the places of order.json. */
const readQueue = (queue: string): {tickets: QueueTicket[]; strays: string[]; order: Map<string, number>} => {
  let names: string[];
  try { names = readdirSync(queue).sort(); } catch { return {tickets: [], strays: [], order: new Map()}; }
  const order = readOrder(queue);
  const tickets: QueueTicket[] = [];
  const strays: string[] = [];
  for (const name of names) {
    let silentMs: number;
    try { silentMs = Date.now() - statSync(path.join(queue, name)).mtimeMs; } catch { continue; }
    const match = TICKET_NAME.exec(name);
    if (!match) {
      if (name.endsWith('.tmp') && silentMs > TICKET_FORGET_MS) strays.push(name);
      continue;
    }
    let repo = '?';
    let command = '?';
    let cede = false;
    let cedeUntil: number | null = null;
    let fila: number | null = null;
    try {
      const data = JSON.parse(readFileSync(path.join(queue, name), 'utf8')) as {repo?: unknown; command?: unknown; cede?: unknown; cedeUntil?: unknown; fila?: unknown};
      if (typeof data.repo === 'string') repo = data.repo;
      if (typeof data.command === 'string') command = data.command;
      cede = data.cede === true;
      if (typeof data.cedeUntil === 'number' && Number.isFinite(data.cedeUntil)) cedeUntil = data.cedeUntil;
      if (typeof data.fila === 'number') fila = data.fila;
    } catch { /* the name alone places it */ }
    tickets.push({name, pid: Number(match[2]), enqueuedAt: Number(match[1]), place: placeOf(name, order), repo, command, silentMs, cede, cedeUntil, fila});
  }
  return {tickets: tickets.sort(byPlace), strays, order};
};

/** The baton of a product on its way to the slot (HAR-301): `vez` writes it at its turn, for the `run` that follows. */
type Baton = {pid: number; label: string; at: number};

/**
 * The baton in `queue` while it holds: written after the last boot, less than `batonMs` ago. One that no longer
 * holds, or cannot be read, is removed when `clear` (anyone that waits); `status` only reads.
 */
const readBaton = (queue: string, batonMs: number, clear: boolean): Baton | null => {
  const file = path.join(queue, BATON_FILE);
  let data: {pid?: unknown; label?: unknown; at?: unknown} | null;
  try {
    data = JSON.parse(readFileSync(file, 'utf8')) as typeof data;
  } catch (error) {
    if (clear && errorCode(error) !== 'ENOENT') removeQuietly(file);
    return null;
  }
  const at = typeof data?.at === 'number' ? data.at : NaN;
  // Read after the round began: a baton written meanwhile is a few ms ahead of that round's now.
  if (at >= bootTimeMs() && Math.abs(Date.now() - at) < batonMs) return {pid: Number(data?.pid), label: typeof data?.label === 'string' ? data.label : '?', at};
  if (clear) removeQuietly(file);
  return null;
};

/** What the turn reads of a ticket: its place and name, and whether it cedes and which copy wrote it. */
type Turnable = {name: string; place: number; cede: boolean; fila: number | null};

/**
 * The tickets in the order they take the slot, the turn of HAR-301 (see the top of this file): by place, then,
 * front to back, each product ticket of this copy ("fila": 2, without "cede") goes ahead of the tickets that cede
 * right before it, and stops at the first that does not cede. Not a pairwise comparison: with an older copy's
 * ticket (no "fila") in between, "product before cede" is not transitive. Since no ticket passes one that does not
 * cede, an older copy's ticket has the same tickets ahead of it here as by place, the order the older copy reads:
 * it is first here exactly when it is first by place, and the two copies never wait for each other.
 */
export const inTurn = <T extends Turnable>(tickets: readonly T[]): T[] => {
  const turn = [...tickets].sort(byPlace);
  for (let at = 1; at < turn.length; at += 1) {
    const ticket = turn[at] as T;
    if (ticket.cede || ticket.fila !== FILA) continue;
    let to = at;
    while (to > 0 && (turn[to - 1] as T).cede) to -= 1;
    turn.splice(at, 1);
    turn.splice(to, 0, ticket);
  }
  return turn;
};

/**
 * 'gone' (any waiter removes it): its pid is dead, it was written before the last boot, or it has been
 * silent for 15 minutes; 'quiet' (skipped, kept): silent for over a minute; 'live' otherwise. With
 * `judgeSilence` false (this process woke up less than a minute ago), silence decides nothing.
 */
const judgeTicket = (ticket: QueueTicket, judgeSilence: boolean): 'live' | 'quiet' | 'gone' => {
  if (ticket.enqueuedAt < bootTimeMs() || !alive(ticket.pid)) return 'gone';
  if (!judgeSilence) return 'live';
  if (ticket.silentMs > TICKET_FORGET_MS) return 'gone';
  return ticket.silentMs > TICKET_FRESH_MS ? 'quiet' : 'live';
};

/** The live waiters, in the order they take the slot. Read only: nothing is removed. */
export const renderSlotQueue = (dir = slotDir()): QueueTicket[] =>
  inTurn(readQueue(queueDir(dir)).tickets.filter((ticket) => judgeTicket(ticket, true) === 'live'));

/**
 * The live tickets ahead of `own` in the turn, or all of them when `own` is null, in order. Gone tickets and old
 * temporary files are removed on the way; quiet tickets are skipped.
 */
const ticketsAhead = (queue: string, own: {name: string; cede: boolean} | null, judgeSilence: boolean): QueueTicket[] => {
  const {tickets, strays, order} = readQueue(queue);
  for (const stray of strays) removeQuietly(path.join(queue, stray));
  // The whole queue is judged: in the turn, a product behind this waiter by place can come ahead of it (HAR-301).
  const live: QueueTicket[] = [];
  for (const ticket of tickets) {
    if (ticket.name === own?.name) continue;
    const verdict = judgeTicket(ticket, judgeSilence);
    if (verdict === 'gone') removeQuietly(path.join(queue, ticket.name));
    else if (verdict === 'live') live.push(ticket);
  }
  if (own === null) return inTurn(live);
  // Its place holds while its ticket is away (removed by another waiter, and not written again yet).
  const mine: Turnable = {name: own.name, place: placeOf(own.name, order), cede: own.cede, fila: FILA};
  const turn = inTurn<Turnable>([...live, mine]);
  return turn.slice(0, turn.indexOf(mine)) as QueueTicket[];
};

/** Writes a ticket through a temporary file and a rename; false when the queue cannot be written. */
const writeTicket = (queue: string, name: string, body: string) => {
  const temporary = path.join(queue, `.${name}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    mkdirSync(queue, {recursive: true});
    writeFileSync(temporary, body);
    renameSync(temporary, path.join(queue, name));
    return true;
  } catch {
    removeQuietly(temporary);
    return false;
  }
};

/** The heartbeat: touches the ticket, or writes it again under the same name when it was removed. */
const touchTicket = (queue: string, name: string, body: string) => {
  const now = new Date();
  try { utimesSync(path.join(queue, name), now, now); } catch { writeTicket(queue, name, body); }
};

const describeTicket = (ticket: QueueTicket) => `pid ${ticket.pid} (${ticket.repo}: ${ticket.command}) since ${new Date(ticket.enqueuedAt).toISOString()}`;

/**
 * Takes the slot directory with the atomic mkdir: false when another process has it. A full disk (ENOSPC, EDQUOT) goes
 * up: `run` waits for it as for a busy machine, and `run`, `hold` and `vez` end with one line and EXIT_DISK_FULL.
 */
const makeSlotDir = (dir: string) => {
  try {
    mkdirSync(dir);
    return true;
  } catch (error) {
    if (errorCode(error) !== 'EEXIST') throw error;
    return false;
  }
};

/** Whether the slot is with a product this waiter ceded to: one of its cessions, or one that came after it and took it. */
const heldByCession = (owner: SlotOwner | null, cession: Cession) => owner !== null && owner.cede !== true
  && (cession.to.has(owner.pid) || (Date.parse(owner.startedAt) >= cession.from && !cession.ahead.has(owner.pid)));

/**
 * Waits for the machine-wide render slot, in the order of the queue, and takes it. The slot is
 * released by `release()`, on exit, and on SIGINT/SIGTERM. Nested calls in the same process and
 * children of the owner (RENDER_SLOT_HELD) run under the slot they already hold.
 */
export const acquireRenderSlot = async (options: SlotOptions): Promise<SlotHandle> => {
  const dir = options.dir ?? slotDir();
  const queue = queueDir(dir);
  // The heartbeat beats well inside a minute, whatever pollMs the caller asks for.
  const roundMs = Math.min(options.pollMs ?? POLL_MS, TICKET_FRESH_MS / 4);
  const waitLimitMs = options.waitLimitMs ?? WAIT_LIMIT_MS;
  const log = options.log ?? ((message: string) => console.log(message));
  const repo = options.repo ?? defaultRepo();
  const take = options.take !== false;
  const gapMs = options.cedeGapMs ?? CEDE_GAP_MS;
  const batonMs = options.batonMs ?? BATON_MS;
  // One that cedes: when it last saw a live product ticket ahead of it in the turn (HAR-301).
  let productAheadAt = -Infinity;
  const started = Date.now();
  // The place in the queue: when this waiter first came, never before the last boot nor after now.
  const again = options.since === undefined ? takeSince() : undefined;
  const since = options.since ?? again;
  const arrival = since !== undefined && since >= bootTimeMs() && since <= started ? Math.floor(since) : started;
  const cession: Cession = options.cession ?? {from: again === undefined ? arrival : started, ms: 0, to: new Set(), ahead: new Set()};
  // One that cedes: the product pids it has written a "cede" for in the history, one line each.
  const cededTo = cession.to;
  // Until its limit (HAR-817), and never again after it, whatever the clock says and however often the slot is given back.
  let cede = options.cede === true && cession.stopped !== true;
  const cedeUntil = options.cede === true && options.cedeLimitMs !== undefined ? arrival + options.cedeLimitMs : null;
  const ticketBody = () => `${JSON.stringify({protocol: PROTOCOL, pid: process.pid, repo, command: options.command, fila: FILA, ...(cede ? {cede: true} : {}), ...(cedeUntil === null ? {} : {cedeUntil})})}\n`;
  const cededBefore = cession.ms;
  // Whether the round before this one found the turn with a product it ceded to: the time since then is no wait of its own.
  let ceding = false;
  let said = '';
  let warnedBlocked = false;
  // Typed with `as`: assigned only in the closures below, a `string | null` declared as null narrows to null in the
  // loop, and tsc in the repos that copy this file refused the history's `waiting.name < ticket` (BGC, issue #3).
  let ticket = null as string | null;
  let lastRound = started;
  // A waiter that just started judges silence at once; only one that finds it slept waits a minute.
  let awakeSince = started - TICKET_FRESH_MS;

  // A new message only when the holder or the place in the queue changes.
  const say = (status: string, message: string) => {
    if (status !== said) log(message);
    said = status;
  };
  const dropTicket = () => {
    if (ticket !== null) removeQuietly(path.join(queue, ticket));
    ticket = null;
  };
  const onQueueExit = () => { dropTicket(); };
  const onQueueSignal = (signal: NodeJS.Signals) => {
    dropTicket();
    // Without another handler, Node would keep running once this one returns.
    if (process.listenerCount(signal) === 0) process.exit(signal === 'SIGINT' ? 130 : 143);
  };
  // Issue #48 of background-creator (2026-12-28): on before the ticket, or the slot, is on the disk. Node runs a handler
  // only once the synchronous code ends, but a signal that finds none ends the process there, by the signal, and leaves
  // what it wrote. They stay on until leaveQueue, also when the ticket cannot be written: a handler taken off right
  // after its signal came loses it, and the process goes on. After a signal that did not end the process, because of
  // another handler, only the one it spent goes on again.
  const listen = () => {
    if (!process.listeners('exit').includes(onQueueExit)) process.once('exit', onQueueExit);
    for (const signal of ['SIGINT', 'SIGTERM'] as const) if (!process.listeners(signal).includes(onQueueSignal)) process.once(signal, onQueueSignal);
  };
  const joinQueue = () => {
    if (ticket !== null) return;
    listen();
    const name = ticketName(arrival, process.pid);
    // A queue that cannot be written leaves this waiter without a ticket: it waits behind every
    // live ticket, as before the queue existed.
    if (!writeTicket(queue, name, ticketBody())) return;
    ticket = name;
  };
  const leaveQueue = () => {
    dropTicket();
    process.off('exit', onQueueExit);
    process.off('SIGINT', onQueueSignal);
    process.off('SIGTERM', onQueueSignal);
  };

  mkdirSync(path.dirname(dir), {recursive: true});
  try {
    for (;;) {
      const current = readOwner(dir);
      if (current?.pid === process.pid) return noopHandle();
      const held = Number(process.env[HELD_ENV]);
      if (current && current.pid === held && ownerAlive(current)) return noopHandle();
      const now = Date.now();
      // A round far later than the last one means this process slept (a sleep of the Mac). So did the
      // other waiters: their silence means nothing until they have had a minute to touch their tickets.
      if (now - lastRound > TICKET_FRESH_MS) awakeSince = now;
      if (ceding && options.cededApart === true) cession.ms += now - lastRound;
      lastRound = now;
      if (cede && cedeUntil !== null && now >= cedeUntil) {
        // The ticket decides, for every copy: with one that cannot be written (a full disk), it cedes one more round.
        cede = false;
        if (ticket !== null && !writeTicket(queue, ticket, ticketBody())) cede = true;
        else {
          cession.stopped = true;
          log(`Ceded its turn to product jobs for ${Math.round((now - arrival) / 60_000)} minutes, its limit: from now on it waits in the place it first came, ${new Date(arrival).toISOString()} (HAR-817).`);
        }
      }
      if (ticket !== null) touchTicket(queue, ticket, ticketBody());
      const judgeSilence = now - awakeSince >= TICKET_FRESH_MS;
      const ahead = ticketsAhead(queue, ticket === null ? null : {name: ticket, cede}, judgeSilence);
      if (cede && ahead.some((waiting) => !waiting.cede && waiting.fila === FILA)) productAheadAt = now;
      // A product ticket that came after this one and goes ahead of it in the turn: a cession, in the history.
      if (cede && ticket !== null) {
        for (const waiting of ahead) {
          if (waiting.cede || waiting.fila !== FILA || waiting.name < ticket || cededTo.has(waiting.pid)) continue;
          cededTo.add(waiting.pid);
          recordSlotEvent(dir, {evento: 'cede', pid: process.pid, rotulo: options.command, repo, bilhete: ticket, cede: true, a: {pid: waiting.pid, rotulo: waiting.command}});
        }
      }
      if (cede) for (const waiting of ahead) if (waiting.enqueuedAt < arrival) cession.ahead.add(waiting.pid);
      const next = ahead[0];
      // One that cedes leaves the free slot to a product on its way (HAR-301): for the short gap after a product
      // ticket ahead went away (the hop of `vez`), and while the baton of a `vez` at its turn holds, for its `run`.
      const gap = cede && now - productAheadAt < gapMs;
      const baton = cede && next === undefined ? readBaton(queue, batonMs, true) : null;
      // With an older copy's ticket in the queue (no "fila"), the baton holds nothing: the older copy waits for this
      // one by place, and the product's `run` never passes it, so leaving the slot only stalls the three until the
      // baton wears out (the second review, 2026-10-27: 30 s with nothing running, and the product last).
      const olderWaits = baton !== null && renderSlotQueue(dir).some((waiting) => waiting.fila !== FILA);
      const leavesIt = next === undefined && (gap || (baton !== null && !olderWaits)) && renderSlotHolder(dir) === undefined;
      if (leavesIt && baton !== null && !cededTo.has(baton.pid)) {
        cededTo.add(baton.pid);
        recordSlotEvent(dir, {evento: 'cede', pid: process.pid, rotulo: options.command, repo, bilhete: ticket, cede: true, a: {pid: baton.pid, rotulo: `${VEZ_PREFIX}${baton.label}`}});
      }
      ceding = cede && (leavesIt || (next !== undefined && cededTo.has(next.pid)) || heldByCession(readOwner(dir), cession));
      let waitingFor: string;
      let wayOut: string;
      if (next === undefined && !leavesIt) {
        // `vez`: its turn, with the slot free; the finally below takes the ticket out, unless kept, and nothing is taken.
        if (!take && !exists(dir)) {
          recordSlotEvent(dir, {evento: 'vez', pid: process.pid, rotulo: options.command, repo, bilhete: ticket, espera_s: Math.round((Date.now() - arrival) / 1000)});
          // HAR-726: a turn with no ticket in the queue, until the baton is in, is a free slot to one that cedes.
          if (options.keepTicket === true) { joinQueue(); ticket = null; }
          return {inherited: false, release: () => {}};
        }
        // A waiter that never queued has no handler yet: these hold until the slot's own, below, are on.
        if (take) listen();
        if (take && makeSlotDir(dir)) {
          const owner: SlotOwner = {protocol: PROTOCOL, pid: process.pid, repo, command: options.command, startedAt: new Date().toISOString(), ...(cede ? {cede: true} : {})};
          const temporary = path.join(dir, `${OWNER_FILE}.tmp`);
          writeFileSync(temporary, `${JSON.stringify(owner, null, 2)}\n`);
          renameSync(temporary, path.join(dir, OWNER_FILE));
          // BGC-62: a product queued since the read above goes first. Read with the owner written, so that no waiter takes
          // the folder over meanwhile, and in the place this waiter has or would have; the next round waits as any other.
          if (cede && ticketsAhead(queue, {name: ticket ?? ticketName(arrival, process.pid), cede}, judgeSilence)
            .some((waiting) => !waiting.cede && waiting.fila === FILA)) {
            productAheadAt = Date.now();
            removeSlotDir(dir);
            continue;
          }
          recordSlotEvent(dir, {evento: 'toma', pid: process.pid, rotulo: options.command, repo, bilhete: ticket, cede, ...(cession.stopped === true ? {cedeu: true} : {}), espera_s: Math.round((Date.now() - arrival) / 1000)});
          // The first owner that does not cede spends the baton (HAR-301): the product's `run`, or one that came before
          // it; either way the free slot is no longer one to wait for.
          if (!cede) removeQuietly(path.join(queue, BATON_FILE));
          process.env[HELD_ENV] = String(process.pid);
          // The finally below takes the ticket out.
          const onExit = () => { releaseRenderSlot(dir); };
          const onSignal = (signal: NodeJS.Signals) => {
            releaseRenderSlot(dir);
            // Without another handler, Node would keep running once this one returns.
            if (process.listenerCount(signal) === 0) process.exit(signal === 'SIGINT' ? 130 : 143);
          };
          process.once('exit', onExit);
          process.once('SIGINT', onSignal);
          process.once('SIGTERM', onSignal);
          return {
            inherited: false,
            release: () => {
              releaseRenderSlot(dir);
              process.off('exit', onExit);
              process.off('SIGINT', onSignal);
              process.off('SIGTERM', onSignal);
            },
          };
        }
        const owner = readOwner(dir);
        // Freed between the mkdir above and this read (BGC-36): the next round takes it, at once and without a message.
        if (owner === null && !exists(dir)) continue;
        const stale = isStale(dir, owner);
        if (stale && takeOverStale(dir, owner?.pid ?? null)) continue;
        // A dead owner's slot whose takeover waits on an old mutex of a pid that still runs.
        const blocker = stale ? blockingMutexHolder(`${dir}.takeover`) : null;
        const holder = blocker === null
          ? describeSlotHolder(owner)
          : `${describeSlotHolder(owner)}, whose takeover waits on the mutex ${dir}.takeover, held for over 10 seconds by pid ${blocker}, which still runs`;
        const hint = STUCK_HINT(dir, blocker);
        if (options.wait === false) throw new RenderSlotError('RENDER_SLOT_BUSY', `Another render holds the render slot (${dir}), ${holder}.`, `Run again when it ends. ${hint}`);
        joinQueue();
        say(`held ${owner?.pid ?? 'unwritten'}`, `Waiting for the render slot, ${holder}.`);
        if (blocker !== null && !warnedBlocked) { log(`The takeover of the render slot waits on pid ${blocker}. ${hint}`); warnedBlocked = true; }
        waitingFor = holder;
        // No promise of an automatic takeover while a mutex of a live pid blocks it.
        wayOut = `${blocker === null ? 'Run again when that render ends; a slot whose pid is gone is taken over automatically. ' : ''}${hint}`;
      } else if (next === undefined) {
        const why = baton === null
          ? `a product job left the queue less than ${gapMs / 1000} s ago and may come back for it`
          : `a product is on its way to it (pid ${baton.pid}, "${VEZ_PREFIX}${baton.label}", its turn ${Math.max(0, Math.round((now - baton.at) / 1000))} s ago)`;
        if (options.wait === false) throw new RenderSlotError('RENDER_SLOT_BUSY', `The render slot (${dir}) is free, but ${why}.`, 'Run again in a few seconds.');
        joinQueue();
        say(baton === null ? 'gap' : `baton ${baton.pid} ${baton.at}`, `Waiting for the render slot: it is free, but this waiter cedes its turn and ${why} (HAR-301).`);
        waitingFor = `the slot free, left to a product job: ${why}`;
        wayOut = `A waiter that cedes takes a free slot ${gapMs / 1000} s after the last product job ahead of it left the queue, once no baton of a product holds it (${batonMs / 1000} s at most).`;
      } else {
        // Waiters that came first: the first of them takes the slot when it frees.
        const state = renderSlotHolder(dir);
        const slot = state === undefined ? 'free for the first in the queue' : describeSlotHolder(state.owner);
        const queued = `${ahead.length} ahead in the queue, the next ${describeTicket(next)}`;
        if (options.wait === false) throw new RenderSlotError('RENDER_SLOT_BUSY', `The render slot (${dir}) is ${slot}, and ${queued}.`, 'Run again when they are done.');
        joinQueue();
        say(`queue ${ahead.length} ${next.name} ${state?.owner?.pid ?? 'free'}`, `Waiting for the render slot, ${slot}; ${queued}.`);
        waitingFor = `${slot}, with ${queued}`;
        wayOut = 'Run again when they are done; a waiter whose pid is gone leaves the queue automatically.';
      }
      if (Date.now() - started - (cession.ms - cededBefore) > waitLimitMs) {
        // The whole wait, from when it first came (THB-28, 2026-10-24): `run` hands a waiter that gave the slot back
        // only what is left of its limit, and 82716657 read "Gave up after 57 minutes" at the end of a 4-hour wait.
        const waited = Math.round((waitLimitMs + started - cession.from - cededBefore) / 60_000);
        const ceded = cession.ms > 0 ? `, besides ${Math.round(cession.ms / 60_000)} it ceded to product jobs` : '';
        const relaunch = options.relaunch === undefined ? null : relaunchLine(arrival, options.relaunch);
        throw new RenderSlotError('RENDER_SLOT_TIMEOUT', `Gave up after ${waited} minutes${ceded} waiting for the render slot (${dir}), ${waitingFor}.`, wayOut, relaunch);
      }
      await sleep(roundMs);
    }
  } finally {
    leaveQueue();
  }
};

/** Runs `task` holding the render slot, and releases it however `task` ends. */
export const withRenderSlot = async <T>(task: () => Promise<T>, options: Partial<SlotOptions> = {}): Promise<T> => {
  const slot = await acquireRenderSlot({command: currentCommand(), ...options});
  try {
    return await task();
  } finally {
    slot.release();
  }
};

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SIGNALS = ['SIGINT', 'SIGTERM', 'SIGHUP'] as const;
const EXIT_USAGE = 2;
const EXIT_GAVE_UP = 75;
const EXIT_DISK_FULL = 74; // EX_IOERR: the disk is full (HAR-350)
/** The exit of a refused slot: one line and EXIT_DISK_FULL for a full disk, EXIT_GAVE_UP for a refusal; the rest throws. */
const gaveUp = (error: unknown) => {
  if (diskFull(error)) {
    console.error(diskFullError(error).message);
    return EXIT_DISK_FULL;
  }
  if (!(error instanceof RenderSlotError)) throw error;
  // The command alone on the last line, ready to paste (HAR-620); `vez` gives none, because its caller reads its last line.
  console.error(error.relaunch === null ? error.message : `${error.message} To ask again in the same place of the queue:\n${error.relaunch}`);
  return EXIT_GAVE_UP;
};

/** Why `run` refuses this command line, or null: a .sh script, run directly or through a shell. */
export const refusedCommand = (command: string[]) => {
  const [program, ...args] = command;
  if (program === undefined) return 'Nothing to run: render-slot run -- <command> [args].';
  const name = path.basename(program);
  const script = name.endsWith('.sh') ? program : SHELLS.has(name) ? args.find((arg) => !arg.startsWith('-') && arg.endsWith('.sh')) : undefined;
  if (script === undefined) return null;
  return `Refused: ${script} is a chain of steps. The render slot covers each heavy step, never the script that chains them: run each heavy step inside it with render-slot run.`;
};

/** Sends `signal` to the process group `child` leads (`run` spawns it detached), else to `child` alone. */
const signalGroup = (child: ChildProcess, signal: NodeJS.Signals) => {
  if (child.pid !== undefined && child.pid > 1) {
    try { process.kill(-child.pid, signal); return; } catch { /* no group of its own: the command alone */ }
  }
  try { child.kill(signal); } catch { /* gone meanwhile */ }
};

/**
 * Writes the process group of the command into owner.json (commandPgid), when this process owns the
 * slot: a SIGKILL to `run` leaves the command running in it, and the slot stays held until it ends.
 */
const recordCommandGroup = (dir: string, pgid: number) => {
  try {
    const owner = readOwner(dir);
    if (owner?.pid !== process.pid) return;
    const temporary = path.join(dir, `${OWNER_FILE}.tmp`);
    writeFileSync(temporary, `${JSON.stringify({...owner, commandPgid: pgid}, null, 2)}\n`);
    renameSync(temporary, path.join(dir, OWNER_FILE));
  } catch { /* best effort: without it, the pid alone decides, as before */ }
};

/** How often `run` looks at what its command started (HAR-838): Remotion waits 25 s for the browser that ends up left behind. */
const FOLLOW_MS = 2_000;
/** How long a browser left behind has to close by itself, then after SIGTERM, then after SIGKILL. */
const LEFTOVER_WAITS = [[null, 2_000], ['SIGTERM', 3_000], ['SIGKILL', 2_000]] as const;
const LEFTOVER_POLL_MS = 250;
const PS_TIMEOUT_MS = 5_000;
/** How many processes a line on stderr names: a detached job the command started can be a whole tree. */
const NAMED_MAX = 12;
const PS_LINE = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*\S)\s*$/;
/**
 * The browsers automation brings for itself, by the file a process runs, their helpers too: Chrome for Testing, the headless
 * shell and the Chromium of Playwright. Never the user's own Chrome, nor a Chromium or a browser app installed on the machine;
 * nor their crash handler, which is an orphan from its birth, also while its browser runs, and ends with it.
 */
const AUTOMATION_BROWSER = /^(?!.*\/chrome_crashpad_handler$)(?:.*\/)?(?:Google Chrome for Testing\.app\/Contents\/.+|(?:chrome-)?headless[-_]shell|(?:ms-playwright|\.local-browsers)\/chromium[^/]*\/.*Chromium\.app\/Contents\/.+)$/;

/** A process as `ps` shows it: its parent, its state, when it was born (to the second) and the file it runs. */
export type Running = {ppid: number; stat: string; born: string; file: string};

/** Every process of the machine by pid, or null when `ps` fails, is denied or does not answer in 5 seconds. */
const runningNow = () => new Promise<Map<number, Running> | null>((resolve) => {
  try {
    const ps = execFile('/bin/ps', ['-A', '-o', 'pid=,ppid=,stat=,lstart=,comm='], {encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, env: {...process.env, LC_ALL: 'C'}}, (error, out) => {
      clearTimeout(timer);
      const table = new Map<number, Running>();
      for (const line of out.split('\n')) {
        const [, pid, ppid, stat = '', born = '', file = ''] = PS_LINE.exec(line) ?? [];
        if (pid !== undefined) table.set(Number(pid), {ppid: Number(ppid), stat, born, file});
      }
      resolve(error === null && table.size > 0 ? table : null);
    });
    // Not execFile's own timeout, which waits for ps to be gone: one stuck in the kernel would keep the slot for good.
    const timer = setTimeout(() => {
      resolve(null);
      ps.kill('SIGKILL');
      ps.stdout?.destroy();
      ps.stderr?.destroy();
      ps.unref();
    }, PS_TIMEOUT_MS);
  } catch { resolve(null); /* not even started: a sandbox that denies ps throws here */ }
});

/**
 * Keeps in `seen` (pid to birth) what `table` shows running under the command (HAR-838): under the command itself while it
 * is a child of `self`, and under each one seen before whose pid still has the birth it was seen with. So an orphan and a
 * process that moved to a group of its own stay, and a pid that a stranger took meanwhile leaves, with all that is under it.
 */
export const followCommand = (seen: Map<number, string>, command: number, table: ReadonlyMap<number, Running>, self = process.pid) => {
  const children = new Map<number, number[]>();
  for (const [pid, {ppid}] of table) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  for (const [pid, born] of seen) if (table.get(pid)?.born !== born) seen.delete(pid);
  const top = table.get(command);
  if (top?.ppid === self) seen.set(command, top.born);
  // A Map gives a loop the entries added while it runs: the children of the children too.
  for (const pid of seen.keys()) for (const child of children.get(pid) ?? []) seen.set(child, table.get(child)?.born ?? '');
};

/**
 * What of `seen` still runs, in two: the pids to close, a browser of automation that is an orphan (or under one to close)
 * and all that is under it; and the rest, which is never signalled, a browser whose parent still runs among them.
 */
export const leftBehind = (seen: ReadonlyMap<number, string>, table: ReadonlyMap<number, Running>) => {
  const left = new Map<number, Running>();
  for (const [pid, born] of seen) {
    const row = table.get(pid);
    // Gone, or on its way out: a zombie, and one whose arguments ps can no longer read, which it names in parentheses.
    const leaving = row === undefined || row.stat.startsWith('Z') || /^\(.*\)$/.test(row.file);
    if (!leaving && row.born === born) left.set(pid, row);
  }
  const closes = (pid: number): boolean => {
    const row = left.get(pid);
    if (row === undefined) return false;
    return (row.ppid === 1 && AUTOMATION_BROWSER.test(row.file)) || closes(row.ppid);
  };
  const pids = [...left.keys()];
  return {toClose: pids.filter(closes), kept: pids.filter((pid) => !closes(pid))};
};

/** Closes the browser of automation that the command left running and says so, and names the rest it left (HAR-838). */
const closeLeftBehind = async (seen: Map<number, string>, command: number) => {
  let table = await runningNow();
  if (table === null) {
    console.error('render-slot run: ps did not answer, so what the command may have left running was not looked at.');
    return;
  }
  const files = new Map<number, string>();
  const look = (now: ReadonlyMap<number, Running>) => {
    followCommand(seen, command, now);
    for (const pid of seen.keys()) files.set(pid, now.get(pid)?.file ?? '?');
    return leftBehind(seen, now);
  };
  const names = (pids: Iterable<number>) => {
    const all = [...pids];
    const said = all.slice(0, NAMED_MAX).map((pid) => `pid ${pid} (${path.basename(files.get(pid) ?? '?').slice(0, 60)})`).join(', ');
    return all.length > NAMED_MAX ? `${said} and ${all.length - NAMED_MAX} more` : said;
  };
  const closed = new Set<number>();
  let left = look(table);
  if (left.toClose.length + left.kept.length === 0) return;
  for (const [signal, waitMs] of LEFTOVER_WAITS) {
    // `left` was read just now, with the births: only what is still the same process gets the signal.
    if (signal !== null) for (const leftover of left.toClose) { try { process.kill(leftover, signal); closed.add(leftover); } catch { /* gone meanwhile */ } }
    const until = Date.now() + waitMs;
    do {
      await sleep(LEFTOVER_POLL_MS);
      table = await runningNow();
      if (table !== null) left = look(table);
      // Before any signal, a browser whose parent still runs may be about to lose it: a render that is ending.
    } while ((table === null || left.toClose.length > 0 || (signal === null && left.kept.some((pid) => AUTOMATION_BROWSER.test(files.get(pid) ?? '')))) && Date.now() < until);
    // Never a signal on an old look.
    if (table === null || left.toClose.length === 0) break;
  }
  if (table === null) {
    console.error(`render-slot run: ps stopped answering, so what the command left may still run${closed.size > 0 ? `, also what got a signal: ${names(closed)}` : ''}.`);
    return;
  }
  if (closed.size > 0) console.error(`render-slot run: the command left a browser of automation running; closed it before giving the slot back (HAR-838): ${names(closed)}.`);
  if (left.toClose.length > 0) console.error(`render-slot run: still running after SIGKILL: ${names(left.toClose)}.`);
  if (left.kept.length > 0) console.error(`render-slot run: the command left running, not touched: ${names(left.kept)}.`);
};

/** Follows what the command starts, from now on; the function it gives, once the command ended, closes what it left behind. */
const followWhileRunning = (command: number, everyMs: number) => {
  const seen = new Map<number, string>();
  let ended = false;
  let timer: NodeJS.Timeout | undefined;
  const look = async () => {
    const table = await runningNow();
    // Also a table read as the command ended: it shows what was under it then.
    if (table !== null) followCommand(seen, command, table);
    if (!ended) timer = setTimeout(() => { looking = look(); }, everyMs);
  };
  let looking = look();
  return async () => {
    ended = true;
    clearTimeout(timer);
    await looking;
    await closeLeftBehind(seen, command);
  };
};

/** The machine check `run` asks with the slot in hand (HAR-32): the vault's, which every copy reaches. */
const machineCheckScript = () => path.join(os.homedir(), 'obsidian', 'AI', 'scripts', 'maquina_livre.py');

/**
 * The disk floor, in GiB, `run --light-disk` asks the machine check for (BGC-50), in place of its default of 3 GiB,
 * which renders keep: the harness's floor for light work, the same as ESPERA in cadeia_planos.py, the wait of
 * fila_noite.py, DISCO_MIN_GIB in mutar_copia.py and the `--disco-min 0.7` of the Workflows' line on a disk below 3 GiB.
 */
export const LIGHT_DISK_MIN_GIB = 0.7;

/**
 * Asks the machine check, with the slot in hand, about what the slot does not cover (HAR-32). `busy` is
 * its reason on the answer 3, and null on any other: 0 (free), 4 (not sure) or a check that is missing,
 * fails or times out, which `note` names, so a broken check never keeps a render from running. With `lightDisk`
 * (BGC-50) it asks for the disk floor of light work, LIGHT_DISK_MIN_GIB, instead of the check's own 3 GiB.
 */
const checkMachine = async (dir: string, timeoutMs: number, lightDisk = false): Promise<{busy: string | null; note: string | null}> => {
  const own = process.env.RENDER_SLOT_CHECK ?? '';
  if (own === 'off') return {busy: null, note: null};
  const script = machineCheckScript();
  if (own === '' && !exists(script)) return {busy: null, note: `The machine check ${script} is missing: running without it.`};
  const [program, first] = own === '' ? ['python3', [script]] : [own, []];
  const env: NodeJS.ProcessEnv = {...process.env, RENDER_SLOT_DIR: dir};
  // Under the slot RENDER_SLOT_HELD names, the check looks only at the disk and at renders outside the
  // slot; without it, the slot of this process counts as its family's, and memory and the game count too.
  delete env[HELD_ENV];
  // HAR-437 (2026-11-05): a PYTHONPATH=<fake> set for the job before `run` reached the check, which read a 2 GiB disk
  // on a machine with 8 GiB free and kept the job giving the slot back for 4 h. The check reads this machine, never
  // the job's Python.
  for (const name of CHECK_ENV_DROPPED) delete env[name];
  const diskFloor = lightDisk ? ['--disco-min', String(LIGHT_DISK_MIN_GIB)] : [];
  const answer = await new Promise<{status: number | null; out: string; failure: string | null}>((resolve) => {
    let out = '';
    const check = spawn(program, [...first, '--json', '--fora-da-trava', '--familia', String(process.pid), ...diskFloor], {env, stdio: ['ignore', 'pipe', 'ignore']});
    // Not spawn's own timeout: its timer outlives a check that never started, and kept `run` alive 60 s after its command.
    const timer = setTimeout(() => check.kill('SIGKILL'), timeoutMs);
    const done = (status: number | null, failure: string | null) => { clearTimeout(timer); resolve({status, out, failure}); };
    check.stdout?.on('data', (chunk: Buffer) => { out += String(chunk); });
    check.on('error', (error: Error) => done(null, error.message));
    check.on('close', (status: number | null, signal: NodeJS.Signals | null) => done(status, signal === null ? null : `stopped by ${signal} after ${timeoutMs / 1000} s`));
  });
  let said: {reasons?: unknown; nao_sei?: unknown} = {};
  try { said = JSON.parse(answer.out) as typeof said; } catch { /* not JSON: its last line is the reason */ }
  const lastLine = answer.out.trim().split('\n').pop() ?? '';
  if (answer.status === 3) return {busy: Array.isArray(said.reasons) && said.reasons.length > 0 ? said.reasons.join('; ') : lastLine || 'no reason given', note: null};
  if (answer.status === 0) return {busy: null, note: null};
  if (answer.status === 4) return {busy: null, note: `The machine check could not tell${typeof said.nao_sei === 'string' ? ` (${said.nao_sei})` : ''}: running anyway.`};
  return {busy: null, note: `The machine check failed (${answer.failure ?? `exit ${answer.status}`}): running without it.`};
};

/**
 * What only `run` takes (HAR-32): how long it leaves the slot to the next when the machine is busy, and how long the check may take; the
 * worktree it guards (--repo); whether the check asks for the disk floor of light work (--light-disk, BGC-50), never for a render;
 * and how often it looks at what its command started (HAR-838).
 */
export type RunOptions = {backoffMs?: number; checkTimeoutMs?: number; repo?: string; lightDisk?: boolean; followMs?: number};

/** The worktree `run --repo` guards: its HEAD and, for each path `git status --porcelain` lists, the sha256 of its content ("" when gone). */
export type WorktreeState = {head: string; dirty: Record<string, string>};

/** Reads only. Without --no-optional-locks a `git status` rewrites the index, and one killed midway leaves a 0-byte index.lock that blocks every commit and merge of that worktree (HAR-665). */
const git = (dir: string, args: string[]) => {
  const result = spawnSync('git', ['--no-optional-locks', '-C', dir, ...args], {encoding: 'buffer', maxBuffer: 64 * 1024 * 1024});
  if (result.status !== 0) throw new Error(String(result.stderr ?? result.error?.message ?? `git exited ${result.status}`).trim() || `git ${args[0]} failed`);
  return result.stdout;
};

/** The state of the worktree at dir, or an Error when it is not a git worktree. A repo with no commit has the HEAD "none". */
export const worktreeState = (dir: string): WorktreeState | Error => {
  try {
    git(dir, ['rev-parse', '--is-inside-work-tree']);
    let head = 'none';
    try { head = String(git(dir, ['rev-parse', 'HEAD'])).trim(); } catch { /* no commit yet */ }
    const top = String(git(dir, ['rev-parse', '--show-toplevel'])).trim();
    const fields = String(git(dir, ['status', '--porcelain=v1', '-z', '--untracked-files=all'])).split('\0');
    const dirty: Record<string, string> = {};
    for (let i = 0; i < fields.length; i += 1) {
      const entry = fields[i] ?? '';
      if (entry.length < 4) continue;
      const file = entry.slice(3);
      if (entry[0] === 'R' || entry[0] === 'C') i += 1; // -z: the path it came from follows, as a field of its own
      let hash = '';
      try { hash = createHash('sha256').update(readFileSync(path.join(top, file))).digest('hex'); } catch { /* deleted */ }
      dirty[file] = `${entry.slice(0, 2)} ${hash}`;
    }
    return {head, dirty};
  } catch (error) {
    return new Error(`${dir} is not a git worktree (${error instanceof Error ? error.message : String(error)}).`);
  }
};

/** What changed between two states of a worktree, one line per change; empty when nothing did. */
export const worktreeChanges = (before: WorktreeState, after: WorktreeState): string[] => {
  const lines = before.head === after.head ? [] : [`HEAD ${before.head.slice(0, 12)} → ${after.head.slice(0, 12)}`];
  for (const file of [...new Set([...Object.keys(before.dirty), ...Object.keys(after.dirty)])].sort()) {
    const was = before.dirty[file];
    const now = after.dirty[file];
    if (was === now) continue;
    if (was === undefined) lines.push(`+ ${now?.slice(0, 2)} ${file} (dirty since it joined the queue)`);
    else if (now === undefined) lines.push(`- ${was.slice(0, 2)} ${file} (clean again)`);
    else lines.push(`~ ${now.slice(0, 2)} ${file} (changed again${was.slice(0, 2) === now.slice(0, 2) ? '' : `, was ${was.slice(0, 2).trim()}`})`);
  }
  return lines;
};

/**
 * Takes the slot for `run` on a machine free besides it (HAR-32). With the slot in hand it asks the machine
 * check; on busy it gives the slot back, says why (once per reason), leaves the slot to the next in the
 * queue for backoffMs, without a ticket, and asks again with `since`, the moment it first came, which keeps
 * its place: it never goes ahead of anyone who came before it. The wait limit counts from that moment, so a
 * machine that stays busy ends in RENDER_SLOT_TIMEOUT, as a slot that stays held does; with wait false, in
 * RENDER_SLOT_BUSY at once. A slot it inherits is not checked: its parent took it.
 */
const takeSlotToRun = async (options: SlotOptions & RunOptions): Promise<SlotHandle> => {
  const {backoffMs = BUSY_BACKOFF_MS, checkTimeoutMs = CHECK_TIMEOUT_MS, lightDisk = false, ...slotOptions} = options;
  const log = slotOptions.log ?? ((message: string) => console.log(message));
  const again = slotOptions.since === undefined ? takeSince() : undefined;
  const since = slotOptions.since ?? again ?? Date.now();
  const waitLimitMs = slotOptions.waitLimitMs ?? WAIT_LIMIT_MS;
  // The limit counts from the moment it first came or, asked again with RENDER_SLOT_SINCE, from this start (HAR-620).
  const cession: Cession = {from: again === undefined ? since : Date.now(), ms: 0, to: new Set(), ahead: new Set()};
  const waitedMs = () => Date.now() - cession.from - cession.ms;
  let gaveBack = 0;
  let said = '';
  let saidSince = 0;
  let saidTimes = 0;
  let warned = false;
  let diskSaid = '';
  for (;;) {
    let slot: SlotHandle;
    try {
      slot = await acquireRenderSlot({...slotOptions, since, cession, cededApart: true, waitLimitMs: Math.max(0, waitLimitMs - waitedMs())});
    } catch (error) {
      if (diskFull(error)) {
        const full = diskFullError(error);
        const waited = waitedMs();
        if (waited >= waitLimitMs || slotOptions.wait === false) throw full;
        if (full.detail !== diskSaid) log(`${full.detail} Asking again in ${backoffMs / 1000} s, in the place it first came (${new Date(since).toISOString()}).`);
        diskSaid = full.detail;
        await sleep(Math.min(backoffMs, Math.max(0, waitLimitMs - waited)));
        continue;
      }
      if (!(error instanceof RenderSlotError) || gaveBack === 0) throw error;
      throw new RenderSlotError(error.code, `${error.detail} It had given the slot back ${gaveBack}× since ${new Date(since).toISOString()}, the machine busy outside it: ${said}.`, error.hint, error.relaunch);
    }
    if (slot.inherited) return slot;
    const {busy, note} = await checkMachine(slotOptions.dir ?? slotDir(), checkTimeoutMs, lightDisk);
    if (note !== null) log(note);
    if (busy === null) return slot;
    slot.release();
    gaveBack += 1;
    const waited = waitedMs();
    if (slotOptions.wait === false || waited >= waitLimitMs) {
      const relaunch = slotOptions.wait === false || slotOptions.relaunch === undefined ? null : relaunchLine(since, slotOptions.relaunch);
      throw new RenderSlotError(slotOptions.wait === false ? 'RENDER_SLOT_BUSY' : 'RENDER_SLOT_TIMEOUT', `The machine is busy outside the render slot (${busy}): gave the slot back ${gaveBack}× since ${new Date(since).toISOString()}.`, `Run again once it is free; python3 ~/obsidian/AI/scripts/maquina_livre.py says what keeps it busy.`, relaunch);
    }
    if (busy !== said) {
      log(`The machine is busy outside the render slot: ${busy}. Gave the slot back; asking again in ${backoffMs / 1000} s, in the place it first came (${new Date(since).toISOString()}).`);
      saidSince = Date.now();
      saidTimes = 0;
    }
    said = busy;
    saidTimes += 1;
    if (!warned && Date.now() - saidSince >= busyWarnMs()) {
      // Once per run: the same reason for this long is worth a look (a wrong reading keeps the queue behind it too).
      warned = true;
      const minutes = Math.round((Date.now() - saidSince) / 60_000);
      log(`Warning: gave the slot back ${saidTimes}× in ${minutes} min for the same reason (${busy}). If the machine is not that busy, the check may be reading the wrong one: python3 ~/obsidian/AI/scripts/maquina_livre.py, run by hand, says what it sees.`);
      notifyBusy('render-slot: the machine stays busy', `Gave the slot back ${saidTimes}× in ${minutes} min: ${busy}`.slice(0, 200));
    }
    await sleep(Math.min(backoffMs, waitLimitMs - waited));
  }
};

/**
 * `render-slot run -- <cmd> [args]`: waits for the slot and a machine free besides it (takeSlotToRun), runs the command holding it, and resolves to
 * the exit status. The slot is released only once the command has exited and, after a signal, once
 * nothing of its process group runs.
 */
export const runCommand = async (command: string[], options: Partial<SlotOptions> & RunOptions = {}): Promise<number> => {
  const refusal = refusedCommand(command);
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_USAGE;
  }
  const [program = '', ...args] = command;
  const {repo, followMs = FOLLOW_MS, ...runOptions} = options;
  const guarded = repo === undefined ? null : worktreeState(repo);
  if (guarded instanceof Error) {
    console.error(`render-slot run --repo: ${guarded.message}`);
    return EXIT_USAGE;
  }
  const relaunch = ['node', fileURLToPath(import.meta.url), 'run', ...(repo === undefined ? [] : ['--repo', path.resolve(repo)]), ...(options.lightDisk === true ? ['--light-disk'] : []), '--', ...command];
  let child: ChildProcess | null = null;
  let commandOver = false;
  const forwarded = new Set<NodeJS.Signals>();
  // Registered before the slot's own handlers: while waiting, a signal leaves the queue (the 'exit'
  // handlers take the ticket and the slot out); while the command runs, it goes to the command's whole
  // process group, a step nested under a shell too (HAR-166).
  const onSignal = (signal: NodeJS.Signals) => {
    if (child === null) process.exit(128 + (os.constants.signals[signal] ?? 15));
    // HAR-838: with the command over, its pid may be a stranger's by now; closing what it left ends by itself, in seconds.
    if (commandOver) return;
    forwarded.add(signal);
    signalGroup(child, signal);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    let slot: SlotHandle;
    try {
      slot = await takeSlotToRun({command: command.join(' ').slice(0, 200), log: (message) => console.error(message), relaunch, cedeLimitMs: cedeLimitMs(), ...runOptions, cede: options.cede ?? process.env[CEDE_ENV] === '1'});
    } catch (error) {
      return gaveUp(error);
    }
    if (guarded !== null && repo !== undefined) {
      // The command reads the worktree as it is now, not as it was when the job joined the queue.
      const now = worktreeState(repo);
      const changes = now instanceof Error ? [now.message] : worktreeChanges(guarded, now);
      if (changes.length > 0) {
        slot.release();
        console.error(`render-slot run --repo: the worktree ${repo} changed while this job waited in the queue, and the command would read it as it is now; it did not run. What changed:\n${changes.map((line) => `  ${line}`).join('\n')}\nRun it again from a commit, or once the edits are done.`);
        return EXIT_USAGE;
      }
    }
    // The slot's own signal handlers would release it at once, while the command still runs: only
    // onSignal stays, and the slot is released below, or by its 'exit' handler.
    for (const signal of SIGNALS) for (const listener of process.listeners(signal)) if (listener !== onSignal) process.off(signal, listener);
    try {
      // Detached: the command leads a process group of its own, which a forwarded signal reaches whole.
      // The mark of a chain that cedes stays with this run: a test of the slot that a chain runs is no chain (HAR-301).
      const env: NodeJS.ProcessEnv = {...process.env};
      delete env[CEDE_ENV];
      delete env[SINCE_ENV];
      const started = spawn(program, args, {stdio: 'inherit', detached: true, env});
      child = started;
      if (started.pid !== undefined) recordCommandGroup(options.dir ?? slotDir(), started.pid);
      const closeLeft = started.pid === undefined ? null : followWhileRunning(started.pid, followMs);
      const status = await new Promise<number>((resolve) => {
        started.on('error', (error: Error) => { console.error(`Could not run ${program}: ${error.message}`); resolve(127); });
        started.on('exit', (status: number | null, signal: NodeJS.Signals | null) => resolve(status ?? 128 + (signal ? os.constants.signals[signal] ?? 15 : 0)));
      });
      // After a signal, a step nested under a shell that died can still be rendering: the slot waits for
      // the whole group. A command that exits by itself gives the slot back at once.
      if (forwarded.size > 0 && started.pid !== undefined) while (groupAlive(started.pid)) await sleep(50);
      // HAR-838: before the slot goes to the next. Whatever goes wrong there, the slot is released and the status is the command's.
      commandOver = true;
      if (closeLeft !== null) await closeLeft().catch((error: unknown) => console.error(`render-slot run: could not look for what the command left running: ${String(error)}`));
      return status;
    } finally {
      slot.release();
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
};

export const HOLD_PREFIX = 'hold: ';
const LABEL = /^[\w.-]{1,60}$/;
const HOLD_MAX_MINUTES = 240;

/** Why `hold` or `release` refuses its options, or null. */
export const refusedHold = (label: string | undefined, maxMinutes?: number) => {
  if (label === undefined || !LABEL.test(label)) return 'Usage: render-slot hold --rotulo <label> --max <minutes>; the label is 1 to 60 letters, digits, ".", "_" or "-".';
  if (maxMinutes !== undefined && !(maxMinutes > 0 && maxMinutes <= HOLD_MAX_MINUTES)) return `--max is the minutes the hold may last, more than 0 and at most ${HOLD_MAX_MINUTES}.`;
  return null;
};

/**
 * `render-slot hold --rotulo <label> --max <minutes>`: waits for the slot, holds it as "hold: <label>"
 * until a signal (what `release` sends) or the deadline, and resolves to the exit status.
 */
export const holdSlot = async (label: string, maxMinutes: number, options: Partial<SlotOptions> = {}): Promise<number> => {
  const refusal = refusedHold(label, maxMinutes);
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_USAGE;
  }
  const relaunch = ['node', fileURLToPath(import.meta.url), 'hold', '--rotulo', label, '--max', String(maxMinutes), ...(options.cede === true ? ['--ceder', ...(options.atOnce === true ? ['--na-hora'] : [])] : [])];
  let stop: ((why: string) => void) | null = null;
  // While waiting, a signal (what `release` sends) leaves the queue: the 'exit' handlers take the ticket out.
  const onSignal = (signal: NodeJS.Signals) => {
    if (stop === null) process.exit(128 + (os.constants.signals[signal] ?? 15));
    stop(signal);
  };
  for (const signal of SIGNALS) process.on(signal, onSignal);
  try {
    let slot: SlotHandle;
    try {
      slot = await acquireRenderSlot({command: `${HOLD_PREFIX}${label}`, log: (message) => console.error(message), relaunch, cededApart: true, ...options});
    } catch (error) {
      return gaveUp(error);
    }
    // Only onSignal stays: the slot is released below, once, whatever ends the hold.
    for (const signal of SIGNALS) for (const listener of process.listeners(signal)) if (listener !== onSignal) process.off(signal, listener);
    try {
      console.log(`Holding the render slot as "${HOLD_PREFIX}${label}" (pid ${process.pid}) for at most ${maxMinutes} minutes, until \`render-slot release --rotulo ${label}\`. Heavy commands of this task: ${HELD_ENV}=${process.pid} <command>.`);
      let product: QueueTicket | undefined;
      const why = await new Promise<string>((resolve) => {
        const timer = setTimeout(() => resolve('deadline'), maxMinutes * 60_000);
        // HAR-336 (2026-11-18): a hold of mutation that cedes at once lets a product that comes while it holds go
        // first, now; the round it covers goes on without the slot, and the next round waits behind the product.
        const watch = options.cede === true && options.atOnce === true
          ? setInterval(() => {
            product = renderSlotQueue(options.dir ?? slotDir()).find((ticket) => !ticket.cede && ticket.fila === FILA);
            if (product !== undefined) stop?.('ceded');
          }, options.atOnceCheckMs ?? AT_ONCE_CHECK_MS)
          : null;
        stop = (signal) => { clearTimeout(timer); if (watch !== null) clearInterval(watch); resolve(signal); };
      });
      if (why === 'ceded' && product !== undefined) {
        recordSlotEvent(options.dir ?? slotDir(), {evento: 'cede', pid: process.pid, rotulo: `${HOLD_PREFIX}${label}`, cede: true, a: {pid: product.pid, rotulo: product.command}});
        console.log(`Released the render slot at once: pid ${product.pid} (${product.repo}: ${product.command}), a product job, came while this hold that cedes held it (HAR-336).`);
        return 0;
      }
      console.log(why === 'deadline' ? `Released the render slot: --max ${maxMinutes} minutes passed.` : `Released the render slot (${why}).`);
      return 0;
    } finally {
      slot.release();
    }
  } finally {
    for (const signal of SIGNALS) process.off(signal, onSignal);
  }
};

export const VEZ_PREFIX = 'vez: ';
const VEZ_USAGE = 'render-slot vez --rotulo <label> [--since <ms>] [--max <minutes>] [--conferir]';

/** One line of `input` without its newline: null at the end of `input`, undefined when `limitMs` passes first. */
const readLine = (input: NodeJS.ReadableStream, limitMs: number) => new Promise<string | null | undefined>((resolve) => {
  let text = '';
  const done = (line: string | null | undefined) => {
    clearTimeout(timer);
    input.off('data', onData);
    input.off('end', onEnd);
    input.off('error', onEnd);
    input.pause();
    resolve(line);
  };
  const onData = (chunk: Buffer | string) => {
    text += String(chunk);
    const at = text.indexOf('\n');
    if (at >= 0) done(text.slice(0, at));
  };
  const onEnd = () => done(text === '' ? null : text);
  const timer = setTimeout(() => done(undefined), limitMs);
  input.on('data', onData);
  input.once('end', onEnd);
  input.once('error', onEnd);
});

/** What `vez` alone takes (HAR-301): --conferir, and the stream it reads the answer from (stdin). */
export type TurnOptions = {confirm?: boolean; input?: NodeJS.ReadableStream};

/**
 * `render-slot vez --rotulo <label> [--since <ms>] [--max <minutes>] [--conferir]` (HAR-301): waits in the queue as
 * a product job, as "vez: <label>", and takes nothing; at its turn (the first live ticket, with the slot free or its
 * family's) it writes the baton and resolves to 0. With `confirm` it keeps its ticket beating and reads one line of
 * `input` first: "go" or its end writes the baton, "back" none, both resolve to 0. It resolves to 75 at the wait
 * limit (--max minutes, 240 by default, from `since`), with no answer by then too, and to 2 on a usage error.
 */
export const waitForTurn = async (label: string, maxMinutes = HOLD_MAX_MINUTES, options: Partial<SlotOptions> & TurnOptions = {}): Promise<number> => {
  const {confirm = false, input = process.stdin, ...slotOptions} = options;
  const refusal = refusedHold(label, maxMinutes);
  if (refusal !== null) {
    console.error(refusal.replace('render-slot hold --rotulo <label> --max <minutes>', VEZ_USAGE));
    return EXIT_USAGE;
  }
  const now = Date.now();
  const {since: asked} = slotOptions;
  // Its place and its wait limit both count from when it first came, as for `run` (THB-28).
  const since = asked !== undefined && asked >= bootTimeMs() && asked <= now ? asked : now;
  const limitMs = slotOptions.waitLimitMs ?? maxMinutes * 60_000;
  const command = `${VEZ_PREFIX}${label}`;
  try {
    await acquireRenderSlot({command, log: (message) => console.error(message), ...slotOptions, since, waitLimitMs: Math.max(0, limitMs - (now - since)), cede: false, take: false, keepTicket: true});
  } catch (error) {
    return gaveUp(error);
  }
  const queue = queueDir(slotOptions.dir ?? slotDir());
  const handBaton = () => writeTicket(queue, BATON_FILE, `${JSON.stringify({protocol: PROTOCOL, pid: process.pid, label, at: Date.now()})}\n`);
  // The ticket the wait kept in the queue (HAR-726): it was there before this line, and goes out after the baton.
  const name = ticketName(Math.floor(since), process.pid);
  const ticketBody = `${JSON.stringify({protocol: PROTOCOL, pid: process.pid, repo: slotOptions.repo ?? defaultRepo(), command, fila: FILA})}\n`;
  // Under its family's hold the wait kept no ticket: it goes in here, before the line, as for every other turn.
  touchTicket(queue, name, ticketBody);
  console.log(`Your turn in the render slot queue (pid ${process.pid}, "${command}", there since ${new Date(since).toISOString()}): take the slot now.`);
  if (!confirm) {
    handBaton();
    removeQuietly(path.join(queue, name));
    return 0;
  }
  // --conferir: the turn stays its own while its caller decides, under the same ticket, beating as in the wait; it
  // takes nothing and frees nothing meanwhile.
  const beat = setInterval(() => touchTicket(queue, name, ticketBody), Math.min(slotOptions.pollMs ?? POLL_MS, TICKET_FRESH_MS / 4));
  let answer: string | null | undefined;
  try {
    answer = await readLine(input, Math.max(0, limitMs - (Date.now() - since)));
  } finally {
    clearInterval(beat);
  }
  const back = answer !== null && answer !== undefined && answer.trim() === 'back';
  // The baton goes in before the ticket goes out: one that cedes never sees the free slot without either.
  if (!back && answer !== undefined) handBaton();
  removeQuietly(path.join(queue, name));
  if (answer === undefined) {
    console.error(`Gave up after ${Math.round(limitMs / 60_000)} minutes in the render slot queue: no "go" or "back" came on stdin at its turn.`);
    return EXIT_GAVE_UP;
  }
  if (back) console.error(`Gave the turn back ("back" on stdin): no baton, and those that cede take the free slot (HAR-301).`);
  return 0;
};

/** `render-slot release --rotulo <label>`: ends the live hold of that label, holding the slot or queued. */
export const releaseHold = async (label: string, dir = slotDir(), waitMs = 10_000): Promise<number> => {
  const refusal = refusedHold(label);
  if (refusal !== null) {
    console.error(refusal);
    return EXIT_USAGE;
  }
  const command = `${HOLD_PREFIX}${label}`;
  const owner = renderSlotHolder(dir)?.owner ?? null;
  const pids = new Set<number>();
  if (owner?.command === command && ownerAlive(owner)) pids.add(owner.pid);
  for (const ticket of renderSlotQueue(dir)) if (ticket.command === command && alive(ticket.pid)) pids.add(ticket.pid);
  if (pids.size === 0) {
    console.error(`No live hold named "${label}" holds or waits for the render slot (${dir}).`);
    return 1;
  }
  for (const pid of pids) {
    try { process.kill(pid, 'SIGTERM'); } catch { /* gone meanwhile */ }
  }
  const until = Date.now() + waitMs;
  while (Date.now() < until && [...pids].some((pid) => alive(pid))) await sleep(50);
  const left = [...pids].filter((pid) => alive(pid));
  if (left.length > 0) {
    console.error(`The hold "${label}" (pid ${left.join(', ')}) did not exit in ${Math.round(waitMs / 1000)} seconds.`);
    return 1;
  }
  console.log(`Released the hold "${label}".`);
  return 0;
};

/**
 * `render-slot move --pid <pid> --up|--down`: trades the place of that pid's live ticket with the live
 * ticket right ahead of it or right behind it, and writes the places in order.json (see the top of this file).
 */
export const moveInQueue = (pid: number, direction: string | undefined, dir = slotDir()): number => {
  if (!Number.isSafeInteger(pid) || pid <= 0 || (direction !== 'up' && direction !== 'down')) {
    console.error(MOVE_USAGE);
    return EXIT_USAGE;
  }
  const queue = queueDir(dir);
  const {tickets, order} = readQueue(queue);
  const live = inTurn(tickets.filter((ticket) => judgeTicket(ticket, true) === 'live'));
  const at = live.findIndex((ticket) => ticket.pid === pid);
  const mover = live[at];
  if (mover === undefined) {
    console.error(`Pid ${pid} does not wait in the render slot queue (${queue}).`);
    return 1;
  }
  const to = direction === 'up' ? at - 1 : at + 1;
  const other = live[to];
  if (other === undefined) {
    console.error(`Pid ${pid} is already the ${direction === 'up' ? 'first' : 'last'} in the render slot queue.`);
    return 1;
  }
  // The turn puts a product ahead of the chains that cede (HAR-301); a move never undoes it.
  if (mover.cede !== other.cede) {
    console.error(`Pid ${pid} ${mover.cede ? 'cedes' : 'does not cede'} its turn and pid ${other.pid}, ${direction === 'up' ? 'ahead of' : 'behind'} it, ${other.cede ? 'does' : 'does not'}: a move never trades a ticket that cedes with one that does not.`);
    return 1;
  }
  // In the turn, a product that went ahead of tickets that cede has a later place than theirs: the places
  // written below rise along the new order, so the places and the turn agree from then on.
  for (const name of order.keys()) {
    const match = TICKET_NAME.exec(name);
    if (match === null || Number(match[1]) < bootTimeMs() || !alive(Number(match[2]))) order.delete(name);
  }
  // Each place stays where it was in the queue, and goes to the ticket that is there now.
  let last = -Infinity;
  for (const ticket of live) {
    const there = ticket === mover ? other : ticket === other ? mover : ticket;
    last = Math.max(ticket.place, last + PLACE_STEP_MS);
    order.set(there.name, last);
  }
  const file = path.join(queue, ORDER_FILE);
  const temporary = path.join(queue, `.${ORDER_FILE}.${process.pid}-${randomBytes(4).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, `${JSON.stringify({keys: Object.fromEntries(order)}, null, 2)}\n`);
    renameSync(temporary, file);
  } catch (error) {
    removeQuietly(temporary);
    console.error(`Could not write ${file}: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  console.log(`Moved pid ${pid} ${direction} in the render slot queue: ${to + 1} of ${live.length}.`);
  return 0;
};

/** Claude Code's folder, with sessions/<pid>.json and the job band watch.json: CLAUDE_CONFIG_DIR, else ~/.claude. */
const claudeDir = () => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');

/** The parent of every pid that runs, from `ps`; empty when `ps` cannot run. */
const processTable = () => {
  const parents = new Map<number, number>();
  const listed = spawnSync('ps', ['-A', '-o', 'pid=,ppid='], {encoding: 'utf8'});
  for (const line of (listed.stdout ?? '').split('\n')) {
    const [pid, ppid] = line.trim().split(/\s+/).map(Number);
    if (pid !== undefined && ppid !== undefined && Number.isInteger(pid) && Number.isInteger(ppid) && pid > 0) parents.set(pid, ppid);
  }
  return parents;
};

/** `pid` and its ancestors, nearest first, down to (not including) pid 1. */
const lineage = (pid: number, parents: Map<number, number>) => {
  const line: number[] = [];
  for (let at = pid; at > 1 && !line.includes(at); at = parents.get(at) ?? 0) line.push(at);
  return line;
};

/** Every pid under `pid`, at any depth. */
const progeny = (pid: number, parents: Map<number, number>) => {
  const found = new Set<number>([pid]);
  let grew = true;
  while (grew) {
    grew = false;
    for (const [child, parent] of parents) {
      if (found.has(parent) && !found.has(child)) { found.add(child); grew = true; }
    }
  }
  found.delete(pid);
  return found;
};

const SESSION_ID = /^[0-9A-Za-z][0-9A-Za-z_-]{7,}$/;

/** The id8 of the Claude Code session above `pid`: the first of its line with a <pid>.json in sessions/. */
const sessionAbove = (pid: number, parents: Map<number, number>, home = claudeDir()) => {
  for (const at of lineage(pid, parents)) {
    try {
      const {sessionId} = JSON.parse(readFileSync(path.join(home, 'sessions', `${at}.json`), 'utf8')) as {sessionId?: unknown};
      if (typeof sessionId === 'string' && SESSION_ID.test(sessionId)) return sessionId.slice(0, 8);
    } catch { /* no session at this pid */ }
  }
  return null;
};

/** The entries of the job band (watch.json); empty when it cannot be read. */
const bandJobs = (home: string): ({id?: unknown; pid?: unknown; log?: unknown; estado?: unknown} | null)[] => {
  let band: unknown;
  try { band = JSON.parse(readFileSync(path.join(home, 'watch.json'), 'utf8')); } catch { return []; }
  const jobs: unknown = Array.isArray(band) ? band : (band as {jobs?: unknown} | null)?.jobs;
  return Array.isArray(jobs) ? jobs : [];
};

/**
 * The `log` (or the `estado`, the state file of `watch_job.py add --estado`) of the first job band entry (watch.json)
 * that has one and whose pid is `pid`, one of its ancestors or one under it.
 */
const jobFile = (pid: number, parents: Map<number, number>, key: 'log' | 'estado', home = claudeDir()) => {
  const related = new Set([...lineage(pid, parents), ...progeny(pid, parents)]);
  for (const job of bandJobs(home)) {
    const file = job?.[key];
    if (typeof job?.pid === 'number' && related.has(job.pid) && typeof file === 'string') return file;
  }
  return null;
};

/** The id of the job band entry nearest to `pid`: the pid itself, else its nearest ancestor, else one under it. */
const nearestJob = (pid: number, parents: Map<number, number>, home = claudeDir()) => {
  const ids = new Map<number, string>();
  for (const job of bandJobs(home)) {
    if (typeof job?.pid === 'number' && typeof job.id === 'string' && !ids.has(job.pid)) ids.set(job.pid, job.id);
  }
  for (const at of [...lineage(pid, parents), ...progeny(pid, parents)]) {
    const id = ids.get(at);
    if (id !== undefined) return id;
  }
  return null;
};

/** The last line of `file` that says something, after the last carriage return of a progress bar; null when unreadable. */
const lastLogLine = (file: string) => {
  let fd: number;
  try { fd = openSync(file, 'r'); } catch { return null; }
  try {
    const size = fstatSync(fd).size;
    const length = Math.min(size, 8192);
    const buffer = Buffer.alloc(length);
    readSync(fd, buffer, 0, length, size - length);
    const lines = buffer.toString('utf8').split(/[\r\n]+/).map((line) => line.trim()).filter((line) => line !== '');
    return (lines[lines.length - 1] ?? '(empty)').slice(0, 200);
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
};

/** `ms` as local "YYYY-MM-DD HH:MM", with the whole minutes since then. */
const localSince = (ms: number, now: number) => {
  const at = new Date(ms);
  const two = (n: number) => String(n).padStart(2, '0');
  return `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())} ${two(at.getHours())}:${two(at.getMinutes())} (${Math.max(0, Math.floor((now - ms) / 60_000))} min ago)`;
};

/** "12 min", "2 h 16 min". */
const duration = (ms: number) => {
  const minutes = Math.max(0, Math.floor(ms / 60_000));
  return minutes < 60 ? `${minutes} min` : `${Math.floor(minutes / 60)} h ${minutes % 60} min`;
};

/** When the holder is expected to let go: the end its job's state line says, or the median of its past holds. */
export type Forecast = {end: number | null; source: 'state' | 'history'; text: string; holds?: number; medianMs?: number; maxMs?: number};
/** The history says something of a holder from this many holds on, of this long or more. */
const FORECAST_HOLDS = 3;
const FORECAST_MIN_S = 60;

/** The end in the last line of a chain's estado.txt (cadeia_planos.py), «fim ~21:12», «… de amanhã» or «… de 2026-12-24», written at `writtenMs`; null without one. */
export const stateEnd = (line: string, writtenMs: number): number | null => {
  const [, hour, minute, tomorrow, year, month, day] = /\bfim ~(\d{2}):(\d{2})(?: de (?:(amanhã)|(\d{4})-(\d{2})-(\d{2})))?/.exec(line) ?? [];
  if (hour === undefined || minute === undefined) return null;
  const at = new Date(writtenMs);
  if (year !== undefined && month !== undefined && day !== undefined) at.setFullYear(Number(year), Number(month) - 1, Number(day));
  else if (tomorrow !== undefined) at.setDate(at.getDate() + 1);
  at.setHours(Number(hour), Number(minute), 0, 0);
  return at.getTime();
};

/** The clock of `ms`, with the day when it is not today's. */
const clock = (ms: number, now: number) => {
  const [day = '', time = ''] = localTime(ms).split(' ');
  return localTime(now).startsWith(day) ? time.slice(0, 5) : `${day} ${time.slice(0, 5)}`;
};

/** The forecast of a holder (HAR-620): its job's state line while that end is ahead, else its past holds, else null. */
const forecastOf = (owner: SlotOwner, state: string | null, dir: string, now: number): Forecast | null => {
  if (state !== null) {
    let end: number | null = null;
    try { end = stateEnd(lastLogLine(state) ?? '', statSync(state).mtimeMs); } catch { /* gone meanwhile */ }
    if (end !== null && end > now) return {end, source: 'state', text: `ends about ${clock(end, now)}, by the state of its job`};
  }
  const holds = slotHistory(dir, now - HISTORY_DAYS * DAY_MS)
    .filter((event) => event.evento === 'solta' && event.repo === owner.repo && event.rotulo === owner.command && (event.segundos ?? 0) >= FORECAST_MIN_S)
    .map((event) => event.segundos ?? 0).sort((a, b) => a - b);
  if (holds.length < FORECAST_HOLDS) return null;
  const middle = Math.floor(holds.length / 2);
  const median = holds.length % 2 === 1 ? holds[middle] ?? 0 : ((holds[middle - 1] ?? 0) + (holds[middle] ?? 0)) / 2;
  const [medianMs, maxMs] = [median * 1000, (holds[holds.length - 1] ?? 0) * 1000];
  const past = `${holds.length} holds in ${HISTORY_DAYS} days, median ${duration(medianMs)}, the longest ${duration(maxMs)}`;
  const end = Date.parse(owner.startedAt) + medianMs;
  return end > now
    ? {end, source: 'history', text: `ends about ${clock(end, now)}, by its ${past}`, holds: holds.length, medianMs, maxMs}
    : {end: null, source: 'history', text: `no end in sight: already past the median of its ${past}`, holds: holds.length, medianMs, maxMs};
};

/** A holder whose command uses less CPU than this, in %, with a log that has not grown for this long, is idle (HAR-620). */
const IDLE_CPU = 1;
export const IDLE_MS = 10 * 60_000;

/** Since when a holder is idle, or null: the newest of its log, of when it took the slot and of the last wake of the Mac. */
export const idleSince = ({cpu, logMs, startedMs, wakeMs, now}: {cpu: number | null; logMs: number | null; startedMs: number; wakeMs: number | null; now: number}): number | null => {
  if (cpu === null || cpu >= IDLE_CPU || logMs === null || wakeMs === null) return null;
  const since = Math.max(logMs, startedMs, wakeMs);
  return now - since >= IDLE_MS ? since : null;
};

/** The entries looked at around a job's log, for something new. */
const AROUND_MAX = 400;
/** The newest write in the folder of a log: its files and folders and those one level under it. A program that writes beside
 * its log opens and closes the file each time: on 2026-12-24 a holder at 0% of CPU, its log quiet for 14 min, had written its
 * obs.json 4 s before. Null when nothing can be read; Infinity past `max` entries. */
export const newestAround = (file: string, max = AROUND_MAX): number | null => {
  let newest: number | null = null;
  let seen = 0;
  let folders = [path.dirname(file)];
  for (const level of [0, 1]) {
    const under: string[] = [];
    for (const folder of folders) {
      let names: string[] = [];
      try { names = readdirSync(folder); } catch { continue; }
      for (const name of names) {
        seen += 1;
        if (seen > max) return Infinity; // not all of it was looked at: never idle
        try {
          const entry = statSync(path.join(folder, name));
          newest = Math.max(newest ?? 0, entry.mtimeMs);
          if (level === 0 && entry.isDirectory()) under.push(path.join(folder, name));
        } catch { /* gone meanwhile */ }
      }
    }
    folders = under;
  }
  return newest;
};

/** A tree that drives a browser that is not its child (ego-browser, a Chrome MCP): the work and the CPU are there. */
const OUTSIDE_BROWSER = /ego-browser|chrome-devtools-mcp|claude-in-chrome|playwright\S*mcp|mcp\S*(?:chrome|playwright)/i;

/** The CPU in % (ps, which decays in about a minute) of the holder's whole tree, its command's group included; null when ps says nothing, or when the tree drives a browser from outside. */
const holderCpu = (owner: SlotOwner) => {
  const listed = spawnSync('ps', ['-A', '-ww', '-o', 'pid=,ppid=,pgid=,pcpu=,command='], {encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: {...process.env, LC_ALL: 'C'}});
  const commands = new Map<number, string>();
  const rows = (listed.stdout ?? '').split('\n').map((line) => {
    const fields = line.trim().split(/\s+/);
    const numbers = fields.slice(0, 4).map(Number);
    commands.set(numbers[0] ?? 0, fields.slice(4).join(' '));
    return numbers;
  });
  const tree = new Set<number>();
  let cpu = 0;
  for (let grew = true; grew;) {
    grew = false;
    for (const [pid = 0, ppid = 0, pgid = 0, used = 0] of rows) {
      if (pid === 0 || tree.has(pid) || !(pid === owner.pid || tree.has(ppid) || (owner.commandPgid !== undefined && pgid === owner.commandPgid))) continue;
      tree.add(pid);
      cpu += used;
      grew = true;
    }
  }
  if ([...tree].some((pid) => OUTSIDE_BROWSER.test(commands.get(pid) ?? ''))) return null;
  return tree.size === 0 || Number.isNaN(cpu) ? null : cpu;
};

/** What `status` says of the holder besides who it is (HAR-620). A `hold` is never idle: holding is all it does. */
const aboutHold = (owner: SlotOwner, parents: Map<number, number>, dir: string, now: number) => {
  const startedMs = Date.parse(owner.startedAt);
  const file = jobFile(owner.pid, parents, 'log');
  let log: {path: string; at: number} | null = null;
  try { if (file !== null) log = {path: file, at: statSync(file).mtimeMs}; } catch { /* gone meanwhile */ }
  let idle: {sinceMs: number; log: string} | null = null;
  const wrote = log === null ? 0 : Math.max(log.at, newestAround(log.path) ?? 0);
  if (log !== null && !owner.command.startsWith(HOLD_PREFIX) && now - Math.max(wrote, startedMs) >= IDLE_MS) {
    const since = idleSince({cpu: holderCpu(owner), logMs: wrote, startedMs, wakeMs: readBoot('/usr/sbin/sysctl', ['-n', 'kern.waketime'], parseSysctlBoot), now});
    if (since !== null) idle = {sinceMs: since, log: log.path};
  }
  return {heldMs: Math.max(0, now - startedMs), forecast: forecastOf(owner, jobFile(owner.pid, parents, 'estado'), dir, now), idle, log};
};

/** The lines of `status` for aboutHold; a hold of under a minute with no forecast has none. */
const holdLines = (owner: SlotOwner, {heldMs, forecast, idle}: ReturnType<typeof aboutHold>, now: number) => [
  ...(heldMs < 60_000 && forecast === null ? [] : [`    held for ${duration(heldMs)}; ${forecast === null ? 'no forecast' : forecast.text}`]),
  ...(idle === null ? [] : [`    idle: under ${IDLE_CPU}% of CPU and nothing new in ${idle.log} nor beside it for ${duration(now - idle.sinceMs)}. Ending a process of another session is Guilherme's call: ! kill ${alive(owner.pid) ? owner.pid : `-- -${owner.commandPgid}`}`]),
];

/** What `status` says of a waiter that cedes: for how long so far and until when; or, past its limit, until when it did (HAR-817). */
const cessionOf = (ticket: QueueTicket, now: number) => {
  const until = ticket.cedeUntil ?? null;
  if (ticket.cede) return `, cedes its turn (${duration(now - ticket.enqueuedAt)} so far, ${until === null ? 'with no limit' : `until ${clock(until, now)}`})`;
  return until === null ? '' : `, ceded its turn until ${clock(until, now)}`;
};

/**
 * `render-slot status` (HAR-167): who holds the slot and who waits in the queue, each with the pid, the
 * repo, the command, since when, the Claude Code session and the last line of its job's log and state file; of the
 * holder, also for how long, until when and whether it is idle (HAR-620). Read only.
 */
export const slotStatus = (dir = slotDir(), now = Date.now()) => {
  const parents = processTable();
  const about = (pid: number, since: number, repo: string, command: string) => {
    const head = `pid ${pid} (${repo}: ${command}) since ${localSince(since, now)}, session ${sessionAbove(pid, parents) ?? 'unknown'}`;
    const log = jobFile(pid, parents, 'log');
    const state = jobFile(pid, parents, 'estado');
    return [head,
      ...(log === null ? [] : [`    log ${log}: ${lastLogLine(log) ?? '(cannot be read)'}`]),
      // The last line of a chain's estado.txt (cadeia_planos.py) has the expected end of its step and of the chain (THB-28).
      ...(state === null ? [] : [`    state ${state}: ${lastLogLine(state) ?? '(cannot be read)'}`])];
  };
  const lines: string[] = [];
  const owner = exists(dir) ? readOwner(dir) : null;
  if (!exists(dir)) {
    lines.push(`The render slot (${dir}) is free.`);
  } else if (renderSlotHolder(dir) === undefined) {
    const gone = owner === null ? 'its owner never wrote owner.json' : `pid ${owner.pid} (${owner.repo}: ${owner.command}), which took it at ${localSince(Date.parse(owner.startedAt), now)}, is gone`;
    lines.push(`The render slot (${dir}) is free: ${gone}; the next render takes it over.`);
  } else if (owner === null) {
    lines.push(`The render slot (${dir}) is ${describeSlotHolder(null)}.`);
  } else {
    const [head, ...log] = about(owner.pid, Date.parse(owner.startedAt), owner.repo, owner.command);
    lines.push(`The render slot (${dir}) is held by ${head}${owner.cede === true ? ', which cedes its turn' : ''}.`, ...log, ...holdLines(owner, aboutHold(owner, parents, dir, now), now));
    if (!alive(owner.pid) && typeof owner.commandPgid === 'number') lines.push(`  Its pid is gone, but its command still runs in process group ${owner.commandPgid}.`);
    if (newerProtocol(owner)) lines.push(`  Written by render-slot protocol ${owner.protocol}, while this copy speaks ${PROTOCOL}: update this copy from ~/obsidian/AI/scripts/render-slot.ts.`);
  }
  const baton = readBaton(queueDir(dir), BATON_MS, false);
  if (baton !== null) lines.push(`  And a product is on its way: pid ${baton.pid} ("${VEZ_PREFIX}${baton.label}") had its turn ${localSince(baton.at, now)}; those that cede leave the free slot to it for ${Math.max(0, Math.ceil((baton.at + BATON_MS - now) / 1000))} s more (HAR-301).`);
  const queue = renderSlotQueue(dir);
  lines.push(queue.length === 0 ? 'Nobody waits in the queue.' : `${queue.length} waiting in the queue, in the order they take the slot:`);
  queue.forEach((ticket, index) => {
    const [head, ...log] = about(ticket.pid, ticket.enqueuedAt, ticket.repo, ticket.command);
    lines.push(`  ${index + 1}. ${head}${ticket.place === ticket.enqueuedAt ? '' : ', moved'}${cessionOf(ticket, now)}.`, ...log);
  });
  return lines.join('\n');
};

/** `render-slot status --json`: what `status` says, as one JSON document for the job band. Read only. */
export const slotStatusJson = (dir = slotDir(), now = Date.now()) => {
  const parents = processTable();
  const about = (pid: number, since: number, repo: string, command: string, cede: boolean) =>
    ({pid, repo, command, since, session: sessionAbove(pid, parents), job: nearestJob(pid, parents), cede});
  const state = exists(dir) ? renderSlotHolder(dir) : undefined;
  const owner = state?.owner ?? null;
  const baton = readBaton(queueDir(dir), BATON_MS, false);
  return {
    free: state === undefined,
    baton: baton === null ? null : {...baton, until: baton.at + BATON_MS},
    holder: owner === null ? null : {...about(owner.pid, Date.parse(owner.startedAt), owner.repo, owner.command, owner.cede === true), ...aboutHold(owner, parents, dir, now)},
    queue: renderSlotQueue(dir).map((ticket, index) => ({
      position: index + 1,
      ...about(ticket.pid, ticket.enqueuedAt, ticket.repo, ticket.command, ticket.cede),
      moved: ticket.place !== ticket.enqueuedAt,
      cedeUntil: ticket.cedeUntil,
    })),
  };
};

/** The value of `--name <value>` in `args`, or undefined. */
const optionValue = (args: string[], name: string) => {
  const at = args.indexOf(name);
  return at >= 0 ? args[at + 1] : undefined;
};

const USAGE = 'Usage: node render-slot.ts run [--repo <dir>] [--light-disk] -- <command> [args] | hold --rotulo <label> --max <minutes> [--ceder [--na-hora]] | vez --rotulo <label> [--since <ms>] [--max <minutes>] [--conferir] | vez --historico [--horas <n>] [--json] | release --rotulo <label> | status [--json] | move --pid <pid> --up|--down';

/**
 * The options of `run` between the verb and its `--` (BGC-50): --repo <dir> and --light-disk, in any order. Null on
 * any other option, a second --repo or one without its value, or no `--`: a usage error, before the queue.
 */
export const parseRunArgs = (args: string[]): {command: string[]; options: RunOptions} | null => {
  const options: RunOptions = {};
  for (let at = 0; at < args.length; at += 1) {
    const arg = args[at];
    const value = args[at + 1];
    if (arg === '--') return {command: args.slice(at + 1), options};
    if (arg === '--light-disk') options.lightDisk = true;
    else if (arg === '--repo' && options.repo === undefined && value !== undefined && value !== '--') {
      options.repo = value;
      at += 1;
    } else return null; // an unknown option, a second --repo or one without its value
  }
  return null;
};

const isMain = () => {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
};

if (isMain()) {
  const [verb, separator, ...command] = process.argv.slice(2);
  const args = process.argv.slice(3);
  const run = verb === 'run' ? parseRunArgs(args) : null;
  if (verb === 'run' && run !== null) {
    process.exitCode = await runCommand(run.command, run.options);
  } else if (verb === 'run') {
    console.error(USAGE);
    process.exitCode = EXIT_USAGE;
  } else if (verb === 'hold') {
    const max = optionValue(args, '--max');
    process.exitCode = await holdSlot(optionValue(args, '--rotulo') ?? '', max === undefined ? NaN : Number(max), {cede: args.includes('--ceder'), atOnce: args.includes('--ceder') && args.includes('--na-hora')});
  } else if (verb === 'vez' && args.includes('--historico')) {
    const hours = Number(optionValue(args, '--horas') ?? 24);
    if (hours > 0) {
      const events = slotHistory(slotDir(), Date.now() - hours * 3_600_000);
      console.log(args.includes('--json') ? JSON.stringify(events) : historyText(events, hours));
    } else {
      console.error('Usage: render-slot vez --historico [--horas <n>] [--json]; --horas is more than 0 (24 by default).');
      process.exitCode = EXIT_USAGE;
    }
  } else if (verb === 'vez') {
    const max = optionValue(args, '--max');
    const since = optionValue(args, '--since');
    process.exitCode = await waitForTurn(optionValue(args, '--rotulo') ?? '', max === undefined ? HOLD_MAX_MINUTES : Number(max), {...(since === undefined ? {} : {since: Number(since)}), confirm: args.includes('--conferir')});
    // The answer of --conferir was read from stdin, which left open keeps this process running.
    process.stdin.destroy();
  } else if (verb === 'release') {
    process.exitCode = await releaseHold(optionValue(args, '--rotulo') ?? '');
  } else if (verb === 'move') {
    const pid = optionValue(args, '--pid');
    const up = args.includes('--up');
    process.exitCode = moveInQueue(pid === undefined ? NaN : Number(pid), up === args.includes('--down') ? undefined : up ? 'up' : 'down');
  } else if (verb === 'status' && separator === undefined) {
    console.log(slotStatus());
  } else if (verb === 'status' && separator === '--json' && command.length === 0) {
    console.log(JSON.stringify(slotStatusJson()));
  } else {
    console.error(USAGE);
    process.exitCode = EXIT_USAGE;
  }
}
