import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { api, type Account, type Agent, type Chat, type EngineHealth, type Group, type Model, type Person, type State } from './api';
import { Icon, type IconName } from './icons';
import { ThemeToggle } from './theme';

const ENGINES: Record<string, string> = { claude: 'Claude', codex: 'Codex' };
const AUTONOMY: Record<string, string> = {
  full: 'Full access — no prompts, no sandbox',
  auto: 'Auto — a safety check reviews risky steps',
  readonly: 'Read-only — can look, can’t change',
};

const effortName = (e: string) => (e === 'xhigh' ? 'Extra high' : e.charAt(0).toUpperCase() + e.slice(1));

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

// Drops empty fields so the saved YAML only holds what was set.
function clean<T extends object>(o: T): T {
  return Object.fromEntries(Object.entries(o).filter(([, v]) => v !== '' && v !== undefined)) as T;
}

// Each engine's models, asked once per page load and shared by every card.
const modelLists = new Map<string, Promise<Model[]>>();

function useModels(engine: string): { models: Model[] | null; error: string } {
  const [got, setGot] = useState<{ engine: string; models: Model[] | null; error: string }>({ engine, models: null, error: '' });
  useEffect(() => {
    let list = modelLists.get(engine);
    if (!list) {
      list = api.models(engine).then((r) => r.models);
      list.catch(() => modelLists.delete(engine)); // ask again next time
      modelLists.set(engine, list);
    }
    let alive = true;
    list.then(
      (models) => alive && setGot({ engine, models, error: '' }),
      (e) => alive && setGot({ engine, models: null, error: message(e) }),
    );
    return () => {
      alive = false;
    };
  }, [engine]);
  return got.engine === engine ? got : { models: null, error: '' };
}

const isGroup = (jid: string) => jid.endsWith('@g.us');

// Avatar stands in for a chat's picture: a group icon, a person's initials, or you.
function Avatar({ chat, me, small }: { chat: Chat; me: string; small?: boolean }) {
  const you = chat.jid === me;
  const initials = (chat.name ?? '')
    .split(/\s+/)
    .filter((w) => /^\p{L}/u.test(w))
    .slice(0, 2)
    .map((w) => w[0].toUpperCase())
    .join('');
  let hue = 0;
  for (const c of chat.jid) hue = (hue * 31 + c.charCodeAt(0)) % 360;
  return (
    <span className={`avatar${you ? ' you' : ''}${small ? ' small' : ''}`} style={{ '--h': hue } as CSSProperties} aria-hidden="true">
      {isGroup(chat.jid) ? <Icon name="group" size={small ? 17 : 20} /> : you || !initials ? <Icon name="user" size={small ? 17 : 20} /> : initials}
    </span>
  );
}

// Who names a chat, with its JID in small print under the name.
function Who({ chat, me }: { chat: Chat; me: string }) {
  return (
    <>
      <Avatar chat={chat} me={me} />
      <span className="who">
        <span className="title">{chat.name || chat.jid.split('@')[0]}</span>
        <span className="jid">{chat.jid}</span>
      </span>
    </>
  );
}

// Option is a chat to pick in the new conversation modal. A long name is cut short with "…".
function Option({ chat, me, label, detail, onPick }: { chat: Chat; me: string; label: string; detail: string; onPick: (c: Chat) => void }) {
  return (
    <li>
      <button type="button" title={label} onClick={() => onPick(chat)}>
        <Avatar chat={chat} me={me} small />
        <span className="option-name">{label}</span>
        <span className="option-detail">{detail}</span>
      </button>
    </li>
  );
}

// Mirrors the Go side: the directory name a chat's files live under.
const dirName = (jid: string) => jid.replace(/[^A-Za-z0-9.-]/g, '_');

const PICKED = 'account'; // the number shown last, which this browser remembers

function lastPicked(): string {
  try {
    return localStorage.getItem(PICKED) ?? '';
  } catch {
    return '';
  }
}

// App follows where each number stands and shows one of them: a QR code to scan while it is being
// linked, the editor once it is. Removing a number or linking one switches the page by itself.
export function App() {
  const [accounts, setAccounts] = useState<Account[] | null>(null);
  const [error, setError] = useState('');
  const [picked, setPicked] = useState(lastPicked);
  const refresh = useCallback(
    () =>
      api.accounts().then(
        (r) => (setAccounts(r.accounts), setError('')),
        (e) => setError(message(e)),
      ),
    [],
  );
  useEffect(() => {
    refresh();
    const t = setInterval(refresh, 2000);
    return () => clearInterval(t);
  }, [refresh]);

  if (!accounts?.length) {
    return <main className="page">{error ? <p className="error">{error}</p> : <p className="muted">Loading…</p>}</main>;
  }
  const pick = (id: string) => {
    setPicked(id);
    try {
      localStorage.setItem(PICKED, id);
    } catch {
      // Not remembered; it still switches.
    }
  };
  const add = async () => {
    try {
      const { id } = await api.addAccount();
      await refresh();
      pick(id);
    } catch (e) {
      setError(message(e));
    }
  };
  const shown = accounts.find((a) => a.id === picked) ?? accounts[0];
  const switcher = <Switcher accounts={accounts} shown={shown} onPick={pick} onAdd={add} />;
  const linked = accounts.filter((a) => a.state === 'connected' && a.number);
  return (
    <>
      {/* The other numbers' panels stay, hidden, so changes not saved yet survive a switch. */}
      {linked.map((a) => (
        <Panel key={`${a.id} ${a.number}`} account={a} shown={a === shown} switcher={switcher} />
      ))}
      {!linked.includes(shown) && (
        <main className="page">
          <header className="top">
            <Brand>{switcher}</Brand>
            <ThemeToggle />
          </header>
          <Linking key={shown.id} account={shown} onCancel={accounts.length > 1 ? () => api.removeAccount(shown.id).then(refresh) : undefined} />
        </main>
      )}
      {error && (
        <div className="page">
          <p className="error">{error}</p>
        </div>
      )}
    </>
  );
}

const accountName = (a: Account) => a.me?.name || (a.number ? `+${a.number}` : 'New number');

// Switcher names the number shown, and opens the list of them to show another or link one more.
function Switcher({ accounts, shown, onPick, onAdd }: {
  accounts: Account[];
  shown: Account;
  onPick: (id: string) => void;
  onAdd: () => void;
}) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);
  if (!shown.number && accounts.length === 1) return null; // the first number is being linked
  const choose = (then: () => void) => () => {
    setOpen(false);
    then();
  };
  const linking = accounts.some((a) => !a.number);
  return (
    <div className="switcher" ref={root}>
      <button type="button" className="account" aria-expanded={open} onClick={() => setOpen(!open)}>
        <Dot account={shown} />
        <span className="account-name">
          <b>{accountName(shown)}</b>
          {shown.me?.name && ` · +${shown.number}`}
        </span>
        <Icon name="chevron" size={14} />
      </button>
      {open && (
        <div className="popover accounts">
          <ul className="options">
            {accounts.map((a) => (
              <li key={a.id}>
                <button type="button" aria-current={a === shown} onClick={choose(() => onPick(a.id))}>
                  <Dot account={a} />
                  <span className="option-name">{accountName(a)}</span>
                  {a.me?.name && <span className="option-detail">+{a.number}</span>}
                </button>
              </li>
            ))}
            {!linking && (
              <li>
                <button type="button" onClick={choose(onAdd)}>
                  <Icon name="plus" size={14} />
                  <span className="option-name">Add number</span>
                </button>
              </li>
            )}
          </ul>
        </div>
      )}
    </div>
  );
}

function Dot({ account }: { account: Account }) {
  return <span className={account.state === 'connected' ? 'dot' : 'dot off'} />;
}

function Brand({ children }: { children?: ReactNode }) {
  return (
    <div className="brand">
      <span className="logo">
        <Icon name="chat" size={22} />
      </span>
      <div>
        <h1>baileys-cc-bridge</h1>
        {children}
      </div>
    </div>
  );
}

function Linking({ account, onCancel }: { account: Account; onCancel?: () => Promise<void> }) {
  const [error, setError] = useState('');
  const problem = error || account.error;
  const cancel = onCancel && !account.number && (
    <button type="button" onClick={() => onCancel().catch((e) => setError(message(e)))}>
      Cancel
    </button>
  );
  if (account.state === 'logging_out') {
    return <section className="card center muted">Removing…</section>;
  }
  if (account.state === 'linking' && account.qr) {
    return (
      <section className="card center linking">
        <h2>Link your AI's number</h2>
        <p className="muted">Scan with the WhatsApp number people will message. Claude or Codex answers from it.</p>
        {problem && <p className="error small">{problem}</p>}
        <img className="qr" src={account.qr} alt="QR code to link WhatsApp" />
        <ol className="steps">
          <li>Open WhatsApp on that phone</li>
          <li>
            Settings → <b>Linked devices</b> → <b>Link a device</b>
          </li>
          <li>Point it at this code. It refreshes by itself.</li>
        </ol>
        {cancel}
      </section>
    );
  }
  return (
    <section className="card center">
      <p className="muted">Connecting to WhatsApp…</p>
      {problem && <p className="error small">{problem}</p>}
      {cancel}
    </section>
  );
}

// Panel lists the linked number's conversations. A card opens with its pencil and saves with its
// check; adding and removing a conversation save at once.
function Panel({ account, shown, switcher }: { account: Account; shown: boolean; switcher: ReactNode }) {
  const { id } = account;
  const [state, setState] = useState<State | null>(null);
  const [chats, setChats] = useState<Chat[] | null>(null);
  const [error, setError] = useState('');
  const [leaving, setLeaving] = useState(false);
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<Chat | null>(null);
  const [toast, setToast] = useState<{ id: number; text: string } | null>(null);
  const saved = useRef<Chat[]>([]);
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  const unsaved = useRef(new Set<string>()); // open cards with changes

  useEffect(() => {
    api.state(id).then(
      (s) => {
        saved.current = s.config.chats ?? [];
        setState(s);
        setChats(saved.current);
      },
      (e) => setError(message(e)),
    );
  }, [id]);

  // Leaving with a change not saved yet asks first.
  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => {
      if (unsaved.current.size > 0) e.preventDefault();
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, []);

  useEffect(() => {
    if (!toast) return;
    const t = setTimeout(() => setToast(null), 2400);
    return () => clearTimeout(t);
  }, [toast]);

  const notify = (text: string) => setToast({ id: Date.now(), text });

  // save applies a change to the saved conversations and writes them. Saves run one after another,
  // each on top of the last, so cards saved at the same time all stick.
  const save = (change: (cs: Chat[]) => Chat[], done: string) => {
    const run = queue.current.then(async () => {
      const next = change(saved.current);
      await api.save(id, { chats: next });
      saved.current = next;
      setChats(next);
      notify(done);
    });
    queue.current = run.catch(() => {});
    return run;
  };

  const me = account.me?.id ?? '';

  return (
    <main className="page" hidden={!shown}>
      <header className="top">
        <Brand>{shown && switcher}</Brand>
        <div className="row">
          <EngineStatus />
          {shown && <ThemeToggle />}
          <button type="button" className="ghost" onClick={() => setLeaving(true)}>
            <Icon name="logout" size={16} />
            Remove number
          </button>
          <button type="button" className="primary" disabled={!chats} onClick={() => setAdding(true)}>
            <Icon name="plus" size={16} />
            New conversation
          </button>
        </div>
        {toast && (
          <div key={toast.id} className="toast" role="status">
            <Icon name="check" size={14} />
            {toast.text}
          </div>
        )}
      </header>
      {error && <p className="error">{error}</p>}
      {leaving && <RemoveNumberModal account={account} onClose={() => setLeaving(false)} />}
      {removing && (
        <RemoveModal
          chat={removing}
          onRemove={() => save((cs) => cs.filter((c) => c.jid !== removing.jid), 'Removed')}
          onClose={() => setRemoving(null)}
        />
      )}
      {adding && state && chats && (
        <AddChatModal
          account={id}
          me={me}
          state={state}
          existing={chats}
          onAdd={(c) => save((cs) => [...cs, c], 'Added')}
          onClose={() => setAdding(false)}
        />
      )}

      {state && chats && (
        <>
          <h2 className="section">Conversations</h2>
          <p className="muted">Each conversation has its own agent. Messages anywhere else are ignored.</p>
          {chats.length === 0 && (
            <section className="card empty">
              <span className="choice-icon">
                <Icon name="chat" size={22} />
              </span>
              <p className="muted">
                No conversations yet. Add one with <b>New conversation</b>.
              </p>
            </section>
          )}
          {chats.map((c, i) => (
            <ChatCard
              key={c.jid}
              index={i}
              chat={c}
              me={me}
              state={state}
              defaultDir={`${state.chats_dir}/${dirName(c.jid)}`}
              onSave={(next) => save((cs) => cs.map((x) => (x.jid === c.jid ? next : x)), 'Changes saved')}
              onUnchanged={() => notify('No changes')}
              onRemove={() => setRemoving(c)}
              onUnsaved={(u) => {
                if (u) unsaved.current.add(c.jid);
                else unsaved.current.delete(c.jid);
              }}
            />
          ))}
        </>
      )}
    </main>
  );
}

const PROBLEM: Record<string, string> = { missing: 'Not installed', signed_out: 'Not logged in' };

// EngineStatus shows whether Claude and Codex can run agents here: installed and logged in. One
// that can't opens the command that fixes it. Coming back to the page checks again.
function EngineStatus() {
  const [list, setList] = useState<EngineHealth[] | null>(null);
  const [checking, setChecking] = useState(false);
  const [open, setOpen] = useState('');
  const check = useCallback((fresh: boolean) => {
    setChecking(true);
    api
      .engines(fresh)
      .then((r) => setList(r.engines))
      .catch(() => {})
      .finally(() => setChecking(false));
  }, []);
  useEffect(() => {
    check(false);
  }, [check]);
  // Back from the terminal: the fix may have been run.
  useEffect(() => {
    if (!list?.some((e) => e.state !== 'ready')) return;
    const focus = () => check(true);
    window.addEventListener('focus', focus);
    return () => window.removeEventListener('focus', focus);
  }, [list, check]);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent | KeyboardEvent) => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !(e.target as Element).closest('.engine')) setOpen('');
    };
    document.addEventListener('mousedown', close);
    document.addEventListener('keydown', close);
    return () => {
      document.removeEventListener('mousedown', close);
      document.removeEventListener('keydown', close);
    };
  }, [open]);

  return (
    <div className="engines">
      {Object.keys(ENGINES).map((name) => {
        const h = list?.find((e) => e.name === name);
        const state = h?.state ?? 'checking';
        const ready = state === 'ready' || state === 'checking';
        return (
          <div key={name} className="engine">
            <button
              type="button"
              className={`engine-pill ${state}`}
              title={state === 'ready' ? 'Ready' : state === 'checking' ? 'Checking…' : undefined}
              aria-expanded={ready ? undefined : open === name}
              onClick={() => !ready && setOpen(open === name ? '' : name)}
            >
              <span className="engine-dot" />
              {ENGINES[name]}
            </button>
            {open === name && h && !ready && (
              <div className="popover" role="dialog" aria-label={ENGINES[name]}>
                <b>{PROBLEM[h.state] ?? h.detail}</b>
                {h.fix && <Command text={h.fix} />}
                <button type="button" className="link" disabled={checking} onClick={() => check(true)}>
                  {checking ? 'Checking…' : 'Check again'}
                </button>
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

// Command shows a command to run in a terminal, with a button that copies it.
function Command({ text }: { text: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () =>
    navigator.clipboard.writeText(text).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    });
  return (
    <div className="command">
      <code>{text}</code>
      <IconButton icon={copied ? 'check' : 'copy'} label={copied ? 'Copied' : 'Copy'} onClick={copy} />
    </div>
  );
}

function RemoveModal({ chat, onRemove, onClose }: { chat: Chat; onRemove: () => Promise<void>; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    setBusy(true);
    setError('');
    try {
      await onRemove();
      onClose();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  return (
    <Modal title={`Remove ${chat.name || chat.jid}?`} onClose={onClose}>
      <p>Its agent stops and its messages are ignored from now on.</p>
      <p className="muted">Its history is kept: add it again and the agent picks up where it left off.</p>
      {error && <p className="error small">{error}</p>}
      <div className="row end">
        <button type="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="primary danger-fill" onClick={remove} disabled={busy}>
          {busy ? 'Removing…' : 'Remove'}
        </button>
      </div>
    </Modal>
  );
}

function RemoveNumberModal({ account, onClose }: { account: Account; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const remove = async () => {
    setBusy(true);
    setError('');
    try {
      await api.removeAccount(account.id); // the page moves on once the bridge has let go
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  return (
    <Modal title={`Remove ${accountName(account)}?`} onClose={onClose}>
      <p>
        <b>+{account.number}</b> is unlinked from this Mac and its agents stop.
      </p>
      <p className="muted">Its conversations are kept: add it again and they come back.</p>
      {error && <p className="error small">{error}</p>}
      <div className="row end">
        <button type="button" onClick={onClose} disabled={busy}>
          Cancel
        </button>
        <button type="button" className="primary danger-fill" onClick={remove} disabled={busy}>
          {busy ? 'Removing…' : 'Remove'}
        </button>
      </div>
    </Modal>
  );
}

function Modal({ title, wide, onClose, children }: { title: string; wide?: boolean; onClose: () => void; children: ReactNode }) {
  useEffect(() => {
    const key = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [onClose]);
  return (
    <div className="overlay" onMouseDown={(e) => e.target === e.currentTarget && onClose()}>
      <div className={wide ? 'modal wide' : 'modal'} role="dialog" aria-modal="true" aria-label={title}>
        <h2>{title}</h2>
        {children}
      </div>
    </div>
  );
}

function Field({ label, wide, group, children }: { label: string; wide?: boolean; group?: boolean; children: ReactNode }) {
  const className = wide ? 'field wide' : 'field';
  // A <label> would pass a click on its caption to the group's first button.
  if (group) {
    return (
      <div className={className} role="group" aria-label={label}>
        <span>{label}</span>
        {children}
      </div>
    );
  }
  return (
    <label className={className}>
      <span>{label}</span>
      {children}
    </label>
  );
}

// Segmented picks one of a few options, with a thumb that slides to the chosen one.
function Segmented({ value, options, onChange }: { value: string; options: Record<string, string>; onChange: (v: string) => void }) {
  const keys = Object.keys(options);
  return (
    <div className="segmented" role="radiogroup" style={{ '--n': keys.length, '--i': Math.max(0, keys.indexOf(value)) } as CSSProperties}>
      <span className="thumb" />
      {keys.map((k) => (
        <button key={k} type="button" role="radio" aria-checked={k === value} className={k === value ? 'on' : ''} onClick={() => onChange(k)}>
          {options[k]}
        </button>
      ))}
    </div>
  );
}

// AgentFields edits how a chat's agent runs. A direct chat can be renamed; a group keeps the
// name it has on WhatsApp.
function AgentFields({ value, onChange, defaultDir }: { value: Chat; onChange: (c: Chat) => void; defaultDir: string }) {
  const set = (patch: Partial<Chat>) => onChange(clean({ ...value, ...patch }));
  const engine = value.engine || 'claude';
  return (
    <div className="grid">
      {!isGroup(value.jid) && (
        <Field label="Name">
          <input value={value.name ?? ''} onChange={(e) => onChange({ ...value, name: e.target.value })} />
        </Field>
      )}
      <Field label="Engine" group>
        {/* Models and efforts differ per engine, so switching starts from the new one's defaults. */}
        <Segmented value={engine} options={ENGINES} onChange={(v) => v !== engine && set({ engine: v, model: '', effort: '' })} />
      </Field>
      <Field label="Permissions">
        <select value={value.autonomy || 'full'} onChange={(e) => set({ autonomy: e.target.value })}>
          {Object.entries(AUTONOMY).map(([v, label]) => (
            <option key={v} value={v}>
              {label}
            </option>
          ))}
        </select>
      </Field>
      <ModelFields engine={engine} model={value.model ?? ''} effort={value.effort ?? ''} onChange={set} />
      <Field label="Footer">
        <span className="toggle">
          <input
            type="checkbox"
            role="switch"
            className="switch"
            checked={value.footer !== false}
            onChange={(e) => set({ footer: e.target.checked ? undefined : false })}
          />
          <i>Assisted by {engine === 'codex' ? 'Codex' : 'Claude'}</i>
        </span>
      </Field>
      <Field label="Folder" wide>
        <DirInput value={value.workdir ?? ''} placeholder={defaultDir} onChange={(workdir) => set({ workdir })} />
      </Field>
    </div>
  );
}

// ModelFields picks a model and an effort from what the engine's CLI offers.
function ModelFields({ engine, model, effort, onChange }: {
  engine: string;
  model: string;
  effort: string;
  onChange: (patch: Partial<Agent>) => void;
}) {
  const { models, error } = useModels(engine);
  const chosen = models?.find((m) => m.id === model) ?? models?.[0];
  const efforts = chosen?.efforts ?? [];
  const setModel = (id: string) => {
    const next = models?.find((m) => m.id === id);
    // Keep the effort only if the new model takes it.
    onChange({ model: id, effort: next?.efforts?.includes(effort) ? effort : '' });
  };
  if (!models) {
    return (
      <>
        <Field label="Model">
          <select disabled value="">
            <option value="">{error ? 'Couldn’t load the models' : 'Loading…'}</option>
          </select>
        </Field>
        <Field label="Effort">
          <select disabled value="">
            <option value="">{error ? '' : 'Loading…'}</option>
          </select>
        </Field>
        {error && <span className="error small wide-cell">{error}</span>}
      </>
    );
  }
  return (
    <>
      <Field label="Model">
        <select value={model} title={chosen?.description} onChange={(e) => setModel(e.target.value)}>
          {models.map((m) => (
            <option key={m.id} value={m.id} title={m.description}>
              {m.name}
            </option>
          ))}
          {model && !models.some((m) => m.id === model) && <option value={model}>{model} (not offered)</option>}
        </select>
      </Field>
      <Field label="Effort">
        <select value={effort} disabled={efforts.length === 0 && !effort} onChange={(e) => onChange({ effort: e.target.value })}>
          <option value="">{chosen?.default_effort ? `Model default (${effortName(chosen.default_effort)})` : 'Model default'}</option>
          {efforts.map((e) => (
            <option key={e} value={e}>
              {effortName(e)}
            </option>
          ))}
          {effort && !efforts.includes(effort) && <option value={effort}>{effort} (not offered)</option>}
        </select>
      </Field>
    </>
  );
}

const defaultPrompt = (chat: Chat, state: State) => (isGroup(chat.jid) ? state.default_prompts.group : state.default_prompts.direct);

// promptOf is the system prompt the chat's agent gets: its own, or the default for its kind.
const promptOf = (chat: Chat, state: State) => (chat.system_prompt?.trim() ? chat.system_prompt : defaultPrompt(chat, state));

// PromptField edits the chat's system prompt, which the agent gets after the bridge's own fixed
// instructions: the default for groups or direct chats until it is edited.
function PromptField({ chat, state, onChange }: { chat: Chat; state: State; onChange: (c: Chat) => void }) {
  const fallback = defaultPrompt(chat, state);
  const custom = !!chat.system_prompt?.trim();
  const text = promptOf(chat, state);
  // Back to the exact default text means following the default again.
  const set = (t: string) => onChange(clean({ ...chat, system_prompt: t.trim() === fallback.trim() ? '' : t }));
  return (
    <div className="prompt">
      <div className="row between-tight">
        <span className="label">System prompt</span>
        {custom && (
          <button type="button" className="link" onClick={() => set(fallback)}>
            Reset to default
          </button>
        )}
      </div>
      <textarea rows={10} spellCheck={false} aria-label="System prompt" value={text} onChange={(e) => set(e.target.value)} />
    </div>
  );
}

function DirInput({ value, placeholder, onChange }: { value: string; placeholder: string; onChange: (v: string) => void }) {
  const [problem, setProblem] = useState('');
  useEffect(() => {
    if (!value) {
      setProblem('');
      return;
    }
    const t = setTimeout(() => {
      api.checkDir(value).then(
        (r) => setProblem(r.ok ? '' : (r.error ?? 'not a directory')),
        () => setProblem(''),
      );
    }, 300);
    return () => clearTimeout(t);
  }, [value]);
  const choose = async () => {
    try {
      const { path } = await api.pickDir(value || placeholder);
      if (path) onChange(path);
    } catch (e) {
      setProblem(message(e));
    }
  };
  return (
    <div className="dir">
      <div className="row">
        <input value={value} placeholder={placeholder} spellCheck={false} onChange={(e) => onChange(e.target.value)} />
        <button type="button" onClick={choose}>
          Choose…
        </button>
        {value && (
          <button type="button" className="ghost" title="Use the conversation’s own folder" onClick={() => onChange('')}>
            ×
          </button>
        )}
      </div>
      {problem && <span className="error small">{problem}</span>}
    </div>
  );
}

// ChatCard shows a conversation folded to its name and main settings. Its header unfolds it to the
// settings as text and folds it again. The pencil turns them into fields; the check saves the
// changes, the cross drops them, and both leave the card as the pencil found it: unfolded to the
// text, or folded.
function ChatCard({ index, chat, me, state, defaultDir, onSave, onUnchanged, onRemove, onUnsaved }: {
  index: number;
  chat: Chat;
  me: string;
  state: State;
  defaultDir: string;
  onSave: (c: Chat) => Promise<void>;
  onUnchanged: () => void; // the check was clicked with nothing to save
  onRemove: () => void;
  onUnsaved: (unsaved: boolean) => void;
}) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  // What the fold holds: the fields stay while the card folds after editing, so it shrinks from
  // them instead of jumping to the shorter text first.
  const [fields, setFields] = useState(false);
  const wasOpen = useRef(false); // whether the pencil found the card unfolded
  const [draft, setDraft] = useState(chat);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const changed = editing && JSON.stringify(draft) !== JSON.stringify(chat);
  const report = useRef(onUnsaved);
  report.current = onUnsaved;
  useEffect(() => {
    report.current(changed);
  }, [changed]);
  useEffect(() => () => report.current(false), []);

  const edit = () => {
    wasOpen.current = open;
    setDraft(chat);
    setError('');
    setEditing(true);
    setFields(true);
    setOpen(true);
  };
  const leave = () => {
    setEditing(false);
    if (wasOpen.current) setFields(false);
    else setOpen(false);
  };
  const toggle = () => {
    if (!open) setFields(false);
    setOpen(!open);
  };
  const done = async () => {
    if (changed) {
      setBusy(true);
      setError('');
      try {
        await onSave(draft);
      } catch (e) {
        return setError(message(e));
      } finally {
        setBusy(false);
      }
    } else {
      onUnchanged();
    }
    leave();
  };
  return (
    <section className={`card chat${open ? ' open' : ''}${editing ? ' editing' : ''}`} style={{ '--i': index } as CSSProperties}>
      <div className="head">
        {/* Folding while editing would hide the changes, so the header waits for the check or the cross. */}
        <button type="button" className="head-toggle" aria-expanded={open} disabled={editing} onClick={toggle}>
          <Who chat={editing ? draft : chat} me={me} />
          {!open && <Summary chat={chat} />}
        </button>
        <div className="actions">
          <IconButton icon="trash" label="Remove" tone="danger" onClick={onRemove} />
          {editing ? (
            <>
              <IconButton icon="x" label="Discard changes" onClick={leave} disabled={busy} />
              <IconButton icon="check" label="Save" tone="primary" onClick={done} disabled={busy} />
            </>
          ) : (
            <IconButton icon="pencil" label="Edit" onClick={edit} />
          )}
        </div>
      </div>
      <div
        className="fold"
        inert={!open}
        onTransitionEnd={(e) => e.target === e.currentTarget && !open && setFields(false)}
      >
        <div>
          <div key={fields ? 'edit' : 'view'} className="mode">
            {fields ? (
              <>
                <AgentFields value={draft} defaultDir={defaultDir} onChange={setDraft} />
                <PromptField chat={draft} state={state} onChange={setDraft} />
                {error && <p className="error small">Couldn’t save: {error}</p>}
              </>
            ) : (
              <AgentView chat={chat} state={state} defaultDir={defaultDir} />
            )}
          </div>
        </div>
      </div>
    </section>
  );
}

// AgentView shows what AgentFields and PromptField edit, as text, laid out like the fields.
function AgentView({ chat, state, defaultDir }: { chat: Chat; state: State; defaultDir: string }) {
  const engine = chat.engine || 'claude';
  const { models } = useModels(engine);
  const id = chat.model ?? '';
  const chosen = models?.find((m) => m.id === id) ?? models?.[0];
  const model = models ? (models.find((m) => m.id === id)?.name ?? id) : id || 'Default model';
  const effort = chat.effort
    ? effortName(chat.effort)
    : chosen?.default_effort
      ? `Model default (${effortName(chosen.default_effort)})`
      : 'Model default';
  const autonomy = chat.autonomy || 'full';
  return (
    <>
      <dl className="grid">
        <Item label="Engine">{ENGINES[engine] ?? engine}</Item>
        <Item label="Permissions">{AUTONOMY[autonomy] ?? autonomy}</Item>
        <Item label="Model">{model}</Item>
        <Item label="Effort">{effort}</Item>
        <Item label="Footer">{chat.footer !== false ? <i>Assisted by {engine === 'codex' ? 'Codex' : 'Claude'}</i> : 'Off'}</Item>
        <Item label="Folder" wide>
          {chat.workdir || defaultDir}
        </Item>
      </dl>
      <div className="prompt">
        <span className="label">System prompt</span>
        <p className="prompt-text">{promptOf(chat, state)}</p>
      </div>
    </>
  );
}

function Item({ label, wide, children }: { label: string; wide?: boolean; children: ReactNode }) {
  return (
    <div className={wide ? 'field wide' : 'field'}>
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

// Summary sums up a folded card's agent: engine, model, and effort and permissions when not the default.
function Summary({ chat }: { chat: Chat }) {
  const engine = chat.engine || 'claude';
  const { models } = useModels(engine);
  const parts = [ENGINES[engine] ?? engine, chat.model ? (models?.find((m) => m.id === chat.model)?.name ?? chat.model) : 'Default model'];
  if (chat.effort) parts.push(`${effortName(chat.effort)} effort`);
  const autonomy = chat.autonomy || 'full';
  if (autonomy !== 'full') parts.push(AUTONOMY[autonomy]?.split(' — ')[0] ?? autonomy);
  return (
    <span className="summary">
      {parts.map((p) => (
        <span key={p} className="pill">
          {p}
        </span>
      ))}
    </span>
  );
}

function IconButton({ icon, label, tone, onClick, disabled }: {
  icon: IconName;
  label: string;
  tone?: 'primary' | 'danger';
  onClick: () => void;
  disabled?: boolean;
}) {
  return (
    <button type="button" className={`icon-button ${tone ?? ''}`} title={label} aria-label={label} onClick={onClick} disabled={disabled}>
      <Icon name={icon} size={18} />
    </button>
  );
}

// AddChatModal adds a chat in three steps: group or direct message, which one, then its agent and
// system prompt.
function AddChatModal({ account, me, state, existing, onAdd, onClose }: {
  account: string;
  me: string;
  state: State;
  existing: Chat[];
  onAdd: (c: Chat) => Promise<void>;
  onClose: () => void;
}) {
  const [step, setStep] = useState<'kind' | 'group' | 'person' | 'agent'>('kind');
  const [from, setFrom] = useState<'group' | 'person'>('group');
  const [chat, setChat] = useState<Chat | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const add = async (c: Chat) => {
    setBusy(true);
    setError('');
    try {
      await onAdd(c);
      onClose();
    } catch (e) {
      setError(message(e));
      setBusy(false);
    }
  };
  const have = useMemo(() => new Set(existing.map((c) => c.jid)), [existing]);
  const pick = (c: Chat) => {
    setChat(c);
    setStep('agent');
  };
  const go = (kind: 'group' | 'person') => {
    setFrom(kind);
    setStep(kind);
  };
  return (
    <Modal title="New conversation" wide={step === 'agent'} onClose={onClose}>
      <div key={step} className="step">
        {step === 'kind' && (
          <div className="choices">
            <button type="button" className="choice" onClick={() => go('group')}>
              <span className="choice-icon">
                <Icon name="group" size={22} />
              </span>
              <span className="choice-text">
                <b>Group</b>
                <span className="muted">a group this number is in</span>
              </span>
              <Icon name="chevron" size={18} />
            </button>
            <button type="button" className="choice" onClick={() => go('person')}>
              <span className="choice-icon">
                <Icon name="user" size={22} />
              </span>
              <span className="choice-text">
                <b>Direct message</b>
                <span className="muted">a person, or “Message yourself”</span>
              </span>
              <Icon name="chevron" size={18} />
            </button>
          </div>
        )}
        {step === 'group' && <GroupPicker account={account} have={have} onPick={pick} onBack={() => setStep('kind')} />}
        {step === 'person' && <PersonPicker account={account} me={me} have={have} onPick={pick} onBack={() => setStep('kind')} />}
        {step === 'agent' && chat && (
          <>
            <div className="row head">
              <Who chat={chat} me={me} />
            </div>
            <AgentFields value={chat} defaultDir={`${state.chats_dir}/${dirName(chat.jid)}`} onChange={setChat} />
            <PromptField chat={chat} state={state} onChange={setChat} />
            {error && <p className="error small">{error}</p>}
            <div className="row end">
              <button type="button" onClick={() => setStep(from)} disabled={busy}>
                Back
              </button>
              <button type="button" className="primary" onClick={() => add(chat)} disabled={busy}>
                {busy ? 'Adding…' : 'Add conversation'}
              </button>
            </div>
          </>
        )}
      </div>
    </Modal>
  );
}

function GroupPicker({ account, have, onPick, onBack }: { account: string; have: Set<string>; onPick: (c: Chat) => void; onBack: () => void }) {
  const [q, setQ] = useState('');
  const [groups, setGroups] = useState<Group[] | null>(null);
  const [err, setErr] = useState('');
  const load = () => {
    setErr('');
    api.groups(account).then(
      (r) => setGroups(r.groups),
      (e) => setErr(message(e)),
    );
  };
  useEffect(load, [account]);
  const needle = q.trim().toLowerCase();
  const list = (groups ?? []).filter((g) => !have.has(g.jid) && g.name.toLowerCase().includes(needle));
  return (
    <>
      <input autoFocus value={q} placeholder="Search your groups" onChange={(e) => setQ(e.target.value)} />
      <ul className="options scroll">
        {list.slice(0, 100).map((g) => (
          <Option
            key={g.jid}
            chat={{ jid: g.jid, name: g.name }}
            me=""
            label={g.name}
            detail={g.size === 1 ? '1 member' : `${g.size} members`}
            onPick={onPick}
          />
        ))}
      </ul>
      {!groups && !err && <p className="muted small">Loading your groups…</p>}
      {groups && list.length === 0 && <p className="muted small">No group matches.</p>}
      {err && <p className="error small">{err}</p>}
      <div className="row between">
        <button type="button" onClick={onBack}>
          Back
        </button>
        <button type="button" className="link" onClick={load}>
          Refresh
        </button>
      </div>
    </>
  );
}

function PersonPicker({ account, me, have, onPick, onBack }: { account: string; me: string; have: Set<string>; onPick: (c: Chat) => void; onBack: () => void }) {
  const [q, setQ] = useState('');
  const [people, setPeople] = useState<Person[] | null>(null);
  useEffect(() => {
    api.people(account).then(
      (r) => setPeople(r.people),
      () => setPeople([]),
    );
  }, [account]);
  const needle = q.trim().toLowerCase();
  const digits = q.replace(/[\s+\-().]/g, '');
  const number = /^\d{7,15}$/.test(digits) ? digits : '';
  const list = (people ?? []).filter(
    (p) => !have.has(p.jid) && ((p.name ?? '').toLowerCase().includes(needle) || (/^\d+$/.test(digits) && p.jid.startsWith(digits))),
  );
  const typed = number && !have.has(`${number}@s.whatsapp.net`) && !list.some((p) => p.jid === `${number}@s.whatsapp.net`);
  const showMe = me && !have.has(me) && (!needle || 'you me message yourself'.includes(needle));
  return (
    <>
      <input autoFocus value={q} placeholder="Search by name, or type a phone number with country code" onChange={(e) => setQ(e.target.value)} />
      <ul className="options scroll">
        {showMe && <Option chat={{ jid: me, name: 'Me' }} me={me} label="You" detail="“Message yourself”" onPick={onPick} />}
        {typed && (
          <Option chat={{ jid: `${number}@s.whatsapp.net`, name: `+${number}` }} me={me} label={`+${number}`} detail="this number" onPick={onPick} />
        )}
        {list.slice(0, 100).map((p) => (
          <Option
            key={p.jid}
            chat={{ jid: p.jid, name: p.name || `+${p.jid.split('@')[0]}` }}
            me={me}
            label={p.name || `+${p.jid.split('@')[0]}`}
            detail={`+${p.jid.split('@')[0]}`}
            onPick={onPick}
          />
        ))}
      </ul>
      {!people && <p className="muted small">Loading…</p>}
      {people && people.length === 0 && !number && (
        <p className="muted small">No names known yet: type the number. Names show up here once people write in a chat.</p>
      )}
      <div className="row between">
        <button type="button" onClick={onBack}>
          Back
        </button>
      </div>
    </>
  );
}
