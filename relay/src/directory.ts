import { errMsg, log } from "./log.ts";
import type { SignalCli, SignalContact } from "./signal.ts";
import type { Store } from "./store.ts";

export function contactDisplayName(c: SignalContact): string | null {
  const join = (...p: (string | null | undefined)[]) => p.filter(Boolean).join(" ").trim();
  const nick = c.nickName || join((c as any).nickGivenName, (c as any).nickFamilyName);
  return (
    nick ||
    c.name ||
    join(c.givenName, c.familyName) ||
    join(c.profile?.givenName, c.profile?.familyName) ||
    c.username ||
    null
  );
}

/** Keeps the contacts/groups tables in sync with signal-cli (names for titles, search for new chats). */
export class Directory {
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  lastRefresh = 0;

  constructor(private store: Store, private signal: SignalCli) {}

  /** Debounced refresh, used when an unknown sender shows up. */
  soon(delayMs = 10000) {
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.refresh();
    }, delayMs);
  }

  refresh(): Promise<void> {
    if (this.running) return this.running;
    this.running = (async () => {
      if (!this.signal.account) return;
      try {
        const contacts = (await this.signal.listContacts()) ?? [];
        this.store.upsertContacts(
          contacts
            .filter((c) => (c.uuid || c.number) && !(c as any).unregistered)
            .map((c) => ({
              uuid: c.uuid,
              number: c.number,
              name: contactDisplayName(c),
              username: c.username,
              isContact: !c.isHidden,
              blocked: !!c.isBlocked,
            })),
        );
        const groups = (await this.signal.listGroups()) ?? [];
        this.store.upsertGroups(
          groups.map((g) => ({
            id: g.id,
            name: g.name ?? "",
            memberCount: Array.isArray(g.members) ? g.members.length : 0,
            isMember: g.isMember !== false,
            blocked: !!g.isBlocked,
          })),
        );
        this.lastRefresh = Date.now();
        log.info("directory refreshed", { contacts: contacts.length, groups: groups.length });
      } catch (e) {
        log.warn("directory refresh failed", { err: errMsg(e) });
      }
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }
}
