import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import { ArrowUp, Mic, Square, X } from 'lucide-react';
import { api } from '../lib/api';
import { ambiguousProjectAnswer, matchAgentIntent, playerHandoffReceipt, presentWorkflow, resolveAgentProjectId, resolveCollaboratorReference, resolveMeaningAnswer, type MeaningOption } from '../lib/agentIntent';
import { setKnownProjectNames } from '../lib/knownProjectNames';
import type { Decision, WorkflowRun } from '../../electron/workflows/workflows';
import { startLocalAgentRecording } from '../lib/localAgentRecording';
import { BOUNCE_INSIGHT_TYPE, FOLLOWUP_INSIGHT_TYPE, NOTE_INSIGHT_TYPE, RETURN_DIGEST_TYPE, SAMPLE_INSIGHT_TYPE, STEM_INSIGHT_TYPE, TAKE_INSIGHT_TYPE, deriveTimedHint, nextReviewAt, pickSuggestion, recordEvent, type HintEvent } from '../lib/proactiveHints';
import { AgentSuggestionLine } from './AgentSuggestionLine';
import { COMPANION_NOTE_MS, clearCompanionDismissalNote, clearHintDismissals, companionDismissalNote, companionHintDismissals, dismissHint, dismissedHintIds, subscribeHintDismissals } from '../lib/hintDismissalStore';
import { pinAfterEdit, pinnedVersion, type SectionPin } from '../lib/noteHintPin';
import { hintEventTime } from '../lib/hintEventTime';
import type { ActionProposalV1 } from '../../electron/brain/actionSchema';
import type { HandoffItem } from '../../electron/phoneHandoff';

type Stage = 'Requested' | 'Needs choice' | 'Needs detail' | 'Proposed' | 'Awaiting approval' | 'Running' | 'Sent to browser' | 'Verified' | 'Not found' | 'Not available' | 'Failed' | 'Unsupported' | 'Cancelled';
type Receipt = {
  id: number; text: string; stages: Stage[]; message?: string; evidence?: string[]; approval?: ActionProposalV1;
  // Two readings of an ambiguous request. Cleared on the first pick so a choice dispatches once.
  choices?: MeaningOption[];
  // Shown under the result when the chosen reading cannot be attributed, e.g. who sent a file.
  caveat?: string;
  filePath?: string;
  // Latest state of a multi-step workflow; its decisions are the only buttons offered.
  workflow?: WorkflowRun;
  // A reply draft_note_reply worded. Copy puts it on this computer's clipboard; nothing is sent.
  draft?: string;
  copied?: 'Copied' | 'Couldn’t copy';
};
type Project = { id: string; project_name: string };
type Version = { id: string; label: string; confirmed: number; version_type: string };

export function AgentComposer() {
  const [input, setInput] = useState('');
  const [projects, setProjects] = useState<Project[]>([]);
  const [project, setProject] = useState('');
  const [active, setActive] = useState('');
  const [roomProject, setRoomProject] = useState('');
  const [versions, setVersions] = useState<Version[]>([]);
  const [pair, setPair] = useState(['', '']);
  const [choosingPair, setChoosingPair] = useState(false);
  const [receipts, setReceipts] = useState<Receipt[]>([]);
  const [busy, setBusy] = useState(false);
  const [voice, setVoice] = useState<'idle' | 'starting' | 'recording' | 'transcribing'>('idle');
  const [voiceMessage, setVoiceMessage] = useState('');
  // One quiet Sample Scout hint for the selected project. Clicking fills the input; nothing runs on its own.
  const [suggestion, setSuggestion] = useState<{ projectId: string; text: string; command: string } | null>(null);
  const dismissedSuggestions = useRef(new Set<string>());
  // Recent watcher events for proactive "what just happened" hints. They only suggest; nothing runs from them.
  const [hintEvents, setHintEvents] = useState<HintEvent[]>([]);
  const [hintClock, setHintClock] = useState(() => Date.now());
  // Dismissed or answered hints. Shared with the companion (hintDismissalStore.ts): a dismissal there lands here too.
  // Those made here are never offered again this session; those made in the companion hold only for the event they
  // covered, so a later event with the same id (a re-bounce that now clips) is shown.
  const dismissedHints = useSyncExternalStore(subscribeHintDismissals, dismissedHintIds);
  const companionDismissed = useSyncExternalStore(subscribeHintDismissals, companionHintDismissals);
  // The last hint dismissed from the companion, so a hint that vanished here is explained by one quiet line.
  const companionNote = useSyncExternalStore(subscribeHintDismissals, companionDismissalNote);
  // Requests a paired phone left for this computer. Choosing one only opens its usual preview.
  const [phoneItems, setPhoneItems] = useState<HandoffItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const recorder = useRef<null | (() => Uint8Array)>(null);
  const epoch = useRef(0);
  const sequence = useRef(0);
  const running = useRef(false);
  const lastNote = useRef<{ projectId: string; commentId: string; text: string; author: string } | null>(null);
  // Only names Studio verified (a note author or a Room sender) ever become the referent of “she” or “they”.
  const lastCollaborator = useRef<{ projectId: string; name: string } | null>(null);
  // The recipe file the last verified export wrote, so “check this recipe for REAPER” has a real target.
  const lastRecipe = useRef<{ projectId: string; path: string } | null>(null);
  // The published version a filled note hint points at. Sending exactly that command plays this
  // version at that moment; an edited command plays the latest published version as usual.
  const pinnedSection = useRef<SectionPin | null>(null);
  const recentProject = useRef('');
  const answeredChoices = useRef(new Set<number>());
  const target = project || active;
  // With one indexed project every command already targets it, so the picker shows that
  // instead of "Choose project" and the producer can see where a command will run.
  const shownProject = target || (projects.length === 1 ? projects[0].id : '');
  // The listed names, so a scoped measuring phrase can name a project such as "Master Plan" (agentIntent.ts).
  // One array per list, so the matcher folds the names once (agentIntent.ts keeps them per array).
  const projectNames = useMemo(() => projects.map(row => row.project_name), [projects]);

  useEffect(() => {
    let mounted = true;
    const refresh = () => {
      const generation = epoch.current;
      return api.projects.getAll().then(rows => {
        if (mounted && generation === epoch.current) { setProjects(rows ?? []); setKnownProjectNames(rows ?? []); }
      }).catch(() => {});
    };
    const focus = () => inputRef.current?.focus();
    const refreshPhone = () => {
      const generation = epoch.current;
      void api.handoff.list().then(rows => {
        if (mounted && generation === epoch.current) setPhoneItems(Array.isArray(rows) ? rows : []);
      }).catch(() => {});
    };
    // One listener does both jobs: the preload's off() cannot remove a wrapped listener,
    // so adding a second one here would leak another handler on every remount.
    const watcherEvent = (payload: unknown) => {
      // Bounce, stem, take, sample and note insights, follow-ups and the return digest only report findings; they cannot change which projects exist.
      const type = (payload as { type?: unknown } | null)?.type;
      if (type !== BOUNCE_INSIGHT_TYPE && type !== STEM_INSIGHT_TYPE && type !== TAKE_INSIGHT_TYPE && type !== SAMPLE_INSIGHT_TYPE && type !== NOTE_INSIGHT_TYPE
        && type !== RETURN_DIGEST_TYPE && type !== FOLLOWUP_INSIGHT_TYPE) void refresh();
      if (!mounted) return;
      const now = Date.now();
      // The receipt time the companion's listener gives the same event (hintEventTime.ts), so a companion dismissal,
      // held per event, covers the composer's copy too.
      const at = hintEventTime(payload, now);
      setHintEvents(rows => recordEvent(rows, payload, at));
      setHintClock(now);
    };
    const roomContext = (event: Event) => setRoomProject((event as CustomEvent<string>).detail);
    const activeProject = (event: Event) => {
      const id = (event as CustomEvent<string>).detail;
      setActive(id);
      if (id) { setProject(''); recentProject.current = id; }
    };
    function clear(event?: unknown) {
      if ((event as { initial?: boolean } | undefined)?.initial) return;
      epoch.current++;
      recorder.current?.();
      recorder.current = null;
      running.current = false;
      lastNote.current = null;
      lastCollaborator.current = null;
      lastRecipe.current = null;
      pinnedSection.current = null;
      recentProject.current = '';
      setReceipts([]); setProjects([]); setKnownProjectNames([]); setProject(''); setActive(''); setBusy(false);
      setInput(''); setVoice('idle'); setVoiceMessage(''); setChoosingPair(false); setRoomProject('');
      setSuggestion(null); dismissedSuggestions.current.clear();
      setHintEvents([]); clearHintDismissals(); setPhoneItems([]);
      void refresh();
      refreshPhone();
    }
    void refresh();
    refreshPhone();
    api.on('agent:focus', focus);
    api.on('handoff:changed', refreshPhone);
    api.on('auth:account', clear);
    api.on('watcher:event', watcherEvent);
    window.addEventListener('wavi:active-project', activeProject);
    window.addEventListener('wavi:room-command-project', roomContext);
    return () => {
      mounted = false;
      epoch.current++;
      recorder.current?.();
      recorder.current = null;
      // Signing out unmounts the composer (App.tsx), maybe before its account event: the names go with it.
      setKnownProjectNames([]);
      api.off('agent:focus', focus);
      api.off('handoff:changed', refreshPhone);
      api.off('auth:account', clear);
      api.off('watcher:event', watcherEvent);
      window.removeEventListener('wavi:active-project', activeProject);
      window.removeEventListener('wavi:room-command-project', roomContext);
    };
  }, []);

  // Main also hears which project is shown: coming back to one with open fixes can bring a return digest.
  useEffect(() => {
    void api.agent.selectProject(target || null, shownProject || null).catch(() => {});
  }, [target, shownProject]);

  useEffect(() => {
    let current = true;
    setSuggestion(null);
    if (shownProject) void api.agent.sampleSuggestion(shownProject).then(result => {
      if (current && result && !dismissedSuggestions.current.has(`${shownProject}:${result.command}`)) setSuggestion({ projectId: shownProject, ...result });
    }).catch(() => {});
    return () => { current = false; };
  }, [shownProject]);

  // Re-check when a burst settles or a hint expires; the hint itself is derived on render.
  useEffect(() => {
    const at = nextReviewAt(hintEvents, hintClock);
    if (at === null) return;
    const timer = setTimeout(() => setHintClock(Date.now()), Math.max(0, at - Date.now()));
    return () => clearTimeout(timer);
  }, [hintEvents, hintClock]);

  useEffect(() => {
    let current = true;
    setPair(['', '']);
    setVersions([]);
    if (choosingPair && target) void api.versions.getByProject(target).then(rows => {
      if (current) setVersions(rows.filter(row => row.confirmed && row.version_type === 'project'));
    }).catch(() => {});
    return () => { current = false; };
  }, [choosingPair, target]);

  function update(id: number, stage: Stage, message?: string, evidence?: string[], approval?: ActionProposalV1, filePath?: string) {
    setReceipts(rows => rows.map(row => row.id === id ? {
      ...row, stages: [...row.stages, stage], message, evidence, approval, filePath,
    } : row));
  }

  async function execute(id: number, action: ActionProposalV1) {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    const generation = epoch.current;
    update(id, 'Running');
    try {
      const result = await api.actions.execute(action);
      if (generation !== epoch.current) return;
      const { projectId } = action.arguments;
      if (result.status === 'preview' && 'approval' in result) {
        // A preview may name a different tool to confirm with (preview_session_report -> write_session_report).
        // The document it would write is shown as the receipt's evidence before anyone approves.
        const confirmTool = 'confirmTool' in result.approval && result.approval.confirmTool ? result.approval.confirmTool : action.tool;
        const document = 'document' in result.approval && result.approval.document
          ? result.approval.document.split('\n').filter(line => line.trim()) : undefined;
        update(id, 'Awaiting approval', result.approval.summary, document, {
          ...action, tool: confirmTool, arguments: { projectId, approvalToken: result.approval.token },
        });
        return;
      }
      if (result.status === 'workflow') {
        const view = presentWorkflow(result.run);
        setReceipts(rows => rows.map(row => row.id === id ? {
          ...row, stages: [...row.stages, view.stage], message: view.headline, workflow: result.run,
          // One line per step, then the exact note an open approval would write.
          evidence: [...view.lines, ...(view.approvalDocument ? view.approvalDocument.split('\n').filter(line => line.trim()) : [])], approval: undefined,
        } : row));
        if (typeof projectId === 'string') recentProject.current = projectId;
        return;
      }
      if ('note' in result && result.note && (result.status === 'opened_player' || result.status === 'seek_verified')) {
        lastNote.current = result.note;
        if (typeof projectId === 'string') lastCollaborator.current = { projectId, name: result.note.author.trim() };
      }
      if (result.status === 'verified' && 'receipt' in result && result.receipt.collaborator && typeof projectId === 'string') {
        lastCollaborator.current = { projectId, name: result.receipt.collaborator };
      }
      const handoff = playerHandoffReceipt(result, action.arguments.position);
      if (result.status === 'verified' && 'receipt' in result) {
        if (typeof projectId === 'string') recentProject.current = projectId;
        if (action.tool === 'export_plugin_recipe' && result.receipt.filePath && typeof projectId === 'string') {
          lastRecipe.current = { projectId, path: result.receipt.filePath };
        }
        update(id, 'Verified', result.receipt.summary, result.receipt.evidence, undefined, result.receipt.filePath);
        const draft = action.tool === 'draft_note_reply' && typeof result.receipt.draft === 'string' ? result.receipt.draft : undefined;
        if (draft) setReceipts(rows => rows.map(row => row.id === id ? { ...row, draft } : row));
      } else if (result.status === 'seek_verified') {
        if (typeof projectId === 'string') recentProject.current = projectId;
        const daw = result.target === 'fl_studio' ? 'FL Studio' : 'Ableton Live';
        const destination = result.note ? `${result.note.author}’s note at ${result.note.timestampSeconds}s` : 'the requested position';
        update(id, 'Verified', `${daw} confirmed playback at ${destination}.${result.warning ? ` ${result.warning}.` : ''}`, result.note ? [result.note.versionId, result.note.commentId] : undefined);
      } else if (handoff) {
        if (typeof projectId === 'string') recentProject.current = projectId;
        update(id, handoff.stage, handoff.message, handoff.evidence);
      } else {
        const reason = 'reason' in result ? result.reason : undefined;
        const evidence = 'evidence' in result ? result.evidence : undefined;
        // "Not found" and "Not available" are honest answers, not errors; only a broken run is "Failed".
        update(id, result.status === 'unsupported' ? 'Unsupported' : result.status === 'not_found' ? 'Not found'
          : result.status === 'unavailable' ? 'Not available' : 'Failed',
          reason ?? (action.tool === 'play_section' || action.tool === 'navigate_to_comment'
            ? 'Could not open that section. Check the project’s published review notes or reconnect Live.'
            : 'Studio could not verify a result. Check the project and try a more specific command.'), evidence);
      }
    } catch {
      if (generation === epoch.current) update(id, 'Failed', 'Studio did not return a receipt. Check the application state before retrying.');
    } finally {
      if (generation === epoch.current) {
        running.current = false;
        setBusy(false);
      }
    }
  }

  /** Local only: the draft goes to this computer's clipboard, as the share sheet copies a link. */
  function copyDraft(row: Receipt) {
    if (!row.draft) return;
    const generation = epoch.current;
    const mark = (copied: Receipt['copied']) => {
      if (generation === epoch.current) setReceipts(rows => rows.map(item => item.id === row.id ? { ...item, copied } : item));
    };
    void navigator.clipboard.writeText(row.draft).then(() => mark('Copied'), () => mark('Couldn’t copy'));
  }

  function decideWorkflow(row: Receipt, decision: Decision) {
    const run = row.workflow;
    if (!run || running.current) return;
    const token = presentWorkflow(run).approvalToken;
    void execute(row.id, { version: 1, tool: 'run_workflow', arguments: {
      projectId: run.projectId, runId: run.runId, decision, ...(decision === 'approve' && token ? { approvalToken: token } : {}),
    } });
  }

  /**
   * Open a phone request the usual desktop way. Main re-validates the item and hands back the
   * preview action (never a token); it then runs through the same execute path as a typed
   * command, so a write still stops at Awaiting approval and a workflow at its proposal.
   */
  async function reviewPhoneItem(item: HandoffItem) {
    if (running.current || latest?.approval) return;
    const generation = epoch.current;
    const taken = await api.handoff.take(item.id).catch(() => null);
    if (generation !== epoch.current) return;
    setPhoneItems(rows => rows.filter(row => row.id !== item.id));
    const id = ++sequence.current;
    const text = `From ${item.deviceName}: ${item.label}`;
    setReceipts(rows => [{ id, text, stages: ['Requested'] }, ...rows.map(row => ({ ...row, choices: undefined })).slice(0, 9)]);
    if (!taken || taken.status !== 'ready') {
      update(id, 'Not available', taken?.reason ?? 'Studio could not open that phone request.');
      return;
    }
    const args = taken.action.arguments;
    // Belt and braces: a phone item only ever opens a preview or a fresh proposal.
    if ('approvalToken' in args || 'decision' in args || 'runId' in args) {
      update(id, 'Failed', 'That phone request carried an approval, so Studio did not open it.');
      return;
    }
    if (item.projectId !== shownProject) { setProject(item.projectId); setActive(''); }
    void execute(id, taken.action);
  }

  function choose(receiptId: number, option: MeaningOption) {
    // A double click or a click racing a typed answer must dispatch at most once per question.
    if (running.current || answeredChoices.current.has(receiptId)) return;
    answeredChoices.current.add(receiptId);
    setReceipts(rows => rows.map(row => row.id === receiptId ? { ...row, choices: undefined, message: `Chose: ${option.label}.` } : row));
    submit(option.command, option.receiptCaveat, true);
  }

  function submit(requested = input.trim(), caveat?: string, fromChoice = false) {
    const text = requested.trim();
    if (!text || running.current) return;
    // A note hint's version pin is for one send of its command (noteHintPin.ts).
    const pin = pinnedSection.current;
    pinnedSection.current = null;
    const pendingChoice = receipts[0];
    const answer = !fromChoice && pendingChoice?.choices ? resolveMeaningAnswer(text, pendingChoice.choices) : null;
    if (answer && pendingChoice) {
      setInput('');
      choose(pendingChoice.id, answer);
      return;
    }
    const id = ++sequence.current;
    setReceipts(rows => [{ id, text, stages: ['Requested'], caveat }, ...rows.map(row => ({ ...row, choices: undefined })).slice(0, 9)]);
    const intent = matchAgentIntent(text, !!roomProject && target === roomProject, new Date(), projectNames);
    if (intent && 'chooseMeaning' in intent) {
      setInput('');
      setReceipts(rows => rows.map(row => row.id === id ? {
        ...row, stages: [...row.stages, 'Needs choice'], message: intent.chooseMeaning.question, choices: intent.chooseMeaning.options,
      } : row));
      return;
    }
    if (!intent || 'clarify' in intent) {
      update(id, intent ? 'Needs detail' : 'Unsupported', intent?.clarify ?? 'This does not match a typed action. Try “Find the latest version” or choose a project and try again.');
      return;
    }
    const note = lastNote.current;
    const projectId = resolveAgentProjectId(intent, projects, target, note?.projectId, recentProject.current);
    if (intent.tool !== 'list_recent_projects' && !projectId) {
      update(id, 'Needs detail', intent.context === 'note' ? 'Open an accessible review note first, then retry.'
        : intent.project ? ambiguousProjectAnswer(intent, projects) ?? 'That project name did not match a unique indexed project. Choose a project and make the request without a name.'
          : 'Which project? Choose one below and retry.');
      return;
    }
    const fields = { ...intent.fields };
    if (intent.tool === 'play_section' && fields.author && note && note.projectId === projectId) {
      const author = fields.author.toLowerCase();
      const previousAuthor = note.author.trim().toLowerCase();
      if (previousAuthor === author || previousAuthor.startsWith(`${author} `)) {
        fields.commentId = note.commentId;
      }
    }
    const versionId = pinnedVersion(pin, { tool: intent.tool, projectId, text, position: fields.position });
    if (versionId) fields.versionId = versionId;
    if (intent.context === 'note') {
      if (!note || note.projectId !== projectId || (intent.topic && !note.text.toLowerCase().includes(intent.topic.toLowerCase()))) {
        update(id, 'Needs detail', 'Which section? Open a review note in this project first, or name its author.');
        return;
      }
      fields.commentId = note.commentId;
    }
    if (intent.context === 'collaborator' && projectId) {
      const reference = resolveCollaboratorReference(lastCollaborator.current, projectId);
      if ('failure' in reference) {
        update(id, 'Needs detail', reference.failure);
        return;
      }
      fields.author = reference.author;
    }
    if (intent.context === 'recipe') {
      if (!lastRecipe.current || lastRecipe.current.projectId !== projectId) {
        update(id, 'Failed', 'Which recipe? Export one first (“Share the vocal chain”), or name the file, like “Check Lead Vox.wavi-recipe.json for REAPER”.');
        return;
      }
      fields.path = lastRecipe.current.path;
    }
    if (intent.context === 'versionPair') {
      if (projectId !== target || !pair[0] || !pair[1] || pair[0] === pair[1]) {
        if (!target && projectId) setProject(projectId);
        setChoosingPair(true);
        update(id, 'Needs detail', 'Choose two different indexed project versions below, then submit again.');
        return;
      }
      [fields.firstVersionId, fields.secondVersionId] = pair;
    }
    setInput('');
    void execute(id, { version: 1, tool: intent.tool, arguments: intent.tool === 'list_recent_projects' ? {} : { ...fields, projectId } });
  }

  async function stopVoice() {
    const stop = recorder.current;
    if (!stop) return;
    recorder.current = null;
    const generation = epoch.current;
    setVoice('transcribing');
    setVoiceMessage('');
    try {
      const result = await api.agent.transcribe(stop());
      if (generation !== epoch.current) return;
      if ('transcript' in result) {
        pinnedSection.current = pinAfterEdit(pinnedSection.current, result.transcript);
        setInput(result.transcript);
        inputRef.current?.focus();
        setVoiceMessage('Transcribed on this device. Review the text before sending.');
      } else setVoiceMessage(result.reason);
    } catch {
      if (generation === epoch.current) setVoiceMessage('Local transcription failed. Type your command instead.');
    } finally {
      if (generation === epoch.current) setVoice('idle');
    }
  }

  async function startVoice() {
    if (voice === 'recording') { await stopVoice(); return; }
    if (voice !== 'idle') return;
    const generation = epoch.current;
    setVoice('starting');
    setVoiceMessage('');
    try {
      const stop = await startLocalAgentRecording(() => void stopVoice());
      if (generation !== epoch.current) { stop(); return; }
      recorder.current = stop;
      setVoice('recording');
    } catch {
      if (generation === epoch.current) {
        setVoice('idle');
        setVoiceMessage('Microphone unavailable. Check Studio’s microphone permission or type your command.');
      }
    }
  }

  useEffect(() => {
    if (!companionNote) return;
    const timer = setTimeout(() => clearCompanionDismissalNote(companionNote.when), Math.max(0, companionNote.when + COMPANION_NOTE_MS - Date.now()));
    return () => clearTimeout(timer);
  }, [companionNote]);

  const latest = receipts[0];
  const quiet = { busy, approvalPending: !!latest?.approval, choicePending: !!latest?.choices, inputHasText: !!input };
  const timedHint = deriveTimedHint(hintEvents, {
    now: hintClock, projects, dismissed: dismissedHints, dismissedAt: companionDismissed, quiet,
    hasRoute: command => { const intent = matchAgentIntent(command, false, new Date(), projectNames); return !!intent && 'tool' in intent; },
  });
  const proactive = timedHint?.hint ?? null;
  const line = pickSuggestion(proactive, suggestion, shownProject, quiet);
  // A hint is answered once its command runs, typed or clicked; it should not keep asking.
  const settleAnsweredHint = (command: string) => {
    const waitingTimed = deriveTimedHint(hintEvents, {
      now: Date.now(), projects, dismissed: dismissedHints, dismissedAt: companionDismissed,
      quiet: { busy: false, approvalPending: false, choicePending: false, inputHasText: false },
      hasRoute: text => { const intent = matchAgentIntent(text, false, new Date(), projectNames); return !!intent && 'tool' in intent; },
    });
    if (!waitingTimed) return;
    const waiting = waitingTimed.hint;
    const asked = matchAgentIntent(command, false, new Date(), projectNames);
    const offered = matchAgentIntent(waiting.command, false, new Date(), projectNames);
    if (asked && offered && 'tool' in asked && 'tool' in offered && asked.tool === offered.tool) {
      dismissHint(waiting.id, waitingTimed.at);
    }
  };
  const control = 'rounded-md border border-border bg-surface px-2 py-1.5 text-xs text-foreground';
  return (
    <section aria-label="Wavi Agent" className="shrink-0 border-t border-border bg-background px-4 py-3">
      <div className="mx-auto max-w-4xl">
        {latest && (
          <div aria-live="polite" className="mb-2 text-xs text-muted-foreground">
            <strong className="text-foreground">{latest.stages.at(-1)}</strong>{latest.message && ` · ${latest.message}`}
            {latest.filePath && <button type="button" className="ml-2 underline" onClick={() => void api.shell.revealInFinder(latest.filePath!)}>
              {latest.filePath.toLowerCase().endsWith('.wav') ? 'Reveal WAV' : 'Reveal file'}
            </button>}
            {latest.draft && <button type="button" className="ml-2 cursor-pointer underline" aria-label="Copy draft reply"
              onClick={() => copyDraft(latest)}>Copy draft</button>}
            {latest.draft && latest.copied && <span role="status" className="ml-2">{latest.copied}</span>}
          </div>
        )}
        <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); if (!latest?.approval) { settleAnsweredHint(input); submit(); } }}>
          <label className="text-xs font-semibold text-foreground" htmlFor="wavi-agent-input">Wavi Agent</label>
          <input id="wavi-agent-input" ref={inputRef} value={input} maxLength={500} onChange={event => { pinnedSection.current = pinAfterEdit(pinnedSection.current, event.target.value); setInput(event.target.value); }}
            className="min-w-40 flex-1 rounded-md border border-border bg-surface px-3 py-2 text-sm text-foreground focus-visible:outline focus-visible:outline-accent"
            placeholder="Find the latest version…" />
          <select aria-label="Command project" className={control} value={shownProject} onChange={event => { setProject(event.target.value); setActive(''); }}>
            <option value="">Choose project</option>
            {projects.map(row => <option key={row.id} value={row.id}>{row.project_name}</option>)}
          </select>
          <button type="button" aria-label={voice === 'recording' ? 'Stop recording' : 'Record a local voice command'}
            disabled={voice === 'starting' || voice === 'transcribing'} onClick={() => void startVoice()} className={control}>
            {voice === 'recording' ? <Square size={16} /> : <Mic size={16} />}
          </button>
          <button type="submit" aria-label="Run command" disabled={busy || !!latest?.approval || !input.trim()} className={control}><ArrowUp size={16} /></button>
        </form>
        {line?.kind === 'proactive' && <AgentSuggestionLine text={line.hint.text} command={line.hint.command}
          title={`${line.hint.reason} Fill in “${line.hint.command}”`} dismissLabel="Dismiss hint"
          onFill={() => {
            // Point the picker at the project the event came from so the filled command targets it.
            // An unknown project leaves the picker alone rather than guessing.
            if (line.hint.projectId && line.hint.projectId !== shownProject) { setProject(line.hint.projectId); setActive(''); }
            pinnedSection.current = line.hint.section && line.hint.projectId
              ? { projectId: line.hint.projectId, command: line.hint.command, ...line.hint.section } : null;
            setInput(line.hint.command); inputRef.current?.focus();
          }}
          onDismiss={() => { if (timedHint) dismissHint(timedHint.hint.id, timedHint.at); }} />}
        {companionNote && <div role="status" className="mt-1 flex items-center gap-1 text-xs text-muted-foreground">
          <span className="min-w-0 truncate" title={companionNote.text}>A hint for {companionNote.projectName} was dismissed in the Wavi Agent companion.</span>
          <button type="button" aria-label="Hide this note" className="cursor-pointer shrink-0 rounded p-0.5 hover:text-foreground"
            onClick={() => clearCompanionDismissalNote(companionNote.when)}>
            <X size={12} />
          </button>
        </div>}
        {line?.kind === 'sample' && <AgentSuggestionLine text={line.hint.text} command={line.hint.command} dismissLabel="Dismiss sample suggestion"
          onFill={() => { pinnedSection.current = null; setInput(line.hint.command); inputRef.current?.focus(); }}
          onDismiss={() => { dismissedSuggestions.current.add(`${line.hint.projectId}:${line.hint.command}`); setSuggestion(null); }} />}
        {phoneItems.length > 0 && <div role="group" aria-label="From your phone" className="mt-1">
          <p className="text-xs font-semibold text-muted-foreground">From your phone</p>
          {phoneItems.slice(0, 3).map(item => <AgentSuggestionLine key={item.id}
            text={`${item.label}${item.projectName ? ` · ${item.projectName}` : ''} · ${item.deviceName}`}
            command={item.label} dismissLabel={`Dismiss phone request: ${item.label}`}
            title={`Asked from ${item.deviceName} at ${new Date(item.receivedAt).toLocaleTimeString()}. Open the preview; nothing runs until you approve.`}
            onFill={() => void reviewPhoneItem(item)}
            onDismiss={() => { setPhoneItems(rows => rows.filter(row => row.id !== item.id)); void api.handoff.dismiss(item.id).catch(() => {}); }} />)}
          {phoneItems.length > 3 && <p className="text-xs text-muted-foreground">{phoneItems.length - 3} more waiting</p>}
        </div>}
        {(voice !== 'idle' || voiceMessage) && <p role="status" className="mt-1 text-xs text-muted-foreground">
          {voice === 'recording' ? 'Recording on this device…' : voice === 'transcribing' ? 'Transcribing on this device…' : voice === 'starting' ? 'Waiting for microphone…' : voiceMessage}
        </p>}
        {choosingPair && <div className="mt-2 flex gap-2">{pair.map((value, index) => (
          <select className={control} key={index} aria-label={`Version ${index + 1}`} value={value} onChange={event => setPair(current => current.map((id, i) => i === index ? event.target.value : id))}>
            <option value="">Choose version</option>
            {versions.map(row => <option key={row.id} value={row.id}>{row.label}</option>)}
          </select>
        ))}</div>}
        {latest?.choices && <div role="group" aria-label={latest.message} className="mt-2 flex flex-col gap-1">
          <p className="text-xs text-foreground">{latest.message}</p>
          {latest.choices.map((option, index) => (
            <button key={option.command} type="button" className={`${control} cursor-pointer text-left`} disabled={busy}
              onClick={() => choose(latest.id, option)}>
              <span className="text-sm text-foreground">{String.fromCharCode(65 + index)}. {option.label}</span>
              <span className="block text-xs text-muted-foreground">{option.detail}</span>
            </button>
          ))}
        </div>}
        {latest?.workflow && (() => {
          const view = presentWorkflow(latest.workflow);
          return <div role="group" aria-label={latest.workflow.title} className="mt-2 rounded-md border border-border p-2 text-xs">
            <ol className="space-y-1">
              {view.steps.map(step => <li key={step.id} className="flex flex-wrap gap-x-2">
                <span className="text-foreground">{step.title}</span>
                <span className="text-muted-foreground">[{step.effect}]</span>
                <span className={step.status === 'verified' ? 'text-foreground' : 'text-muted-foreground'}>{step.status.replace('_', ' ')}</span>
                {step.detail && <span className="w-full text-muted-foreground">{step.detail}</span>}
              </li>)}
            </ol>
            {view.note && <p className="mt-1 text-muted-foreground">{view.note}</p>}
            {view.decisions.length > 0 && <div className="mt-2 flex flex-wrap gap-2">
              {view.decisions.map(({ decision, label }) => (
                <button key={decision} type="button" className={`${control} cursor-pointer`} disabled={busy}
                  onClick={() => decideWorkflow(latest, decision)}>{label}</button>
              ))}
            </div>}
          </div>;
        })()}
        {latest?.approval && <div className="mt-2 flex gap-2">
          <button className={control} disabled={busy} onClick={() => void execute(latest.id, latest.approval!)}>Approve</button>
          <button className={control} onClick={() => update(latest.id, 'Cancelled', 'Nothing was approved.')}>Cancel</button>
        </div>}
        {receipts.length > 0 && <details className="mt-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">Execution receipts</summary>
          <ol className="mt-2 max-h-40 space-y-2 overflow-y-auto">
            {receipts.map(row => <li key={row.id}><strong className="text-foreground">{row.text}</strong><br />
              {row.stages.join(' → ')}{row.message && ` · ${row.message}`}
              {!!row.evidence?.length && <p>Evidence: {row.evidence.join(', ')}</p>}
              {row.caveat && <p>{row.caveat}</p>}
            </li>)}
          </ol>
        </details>}
      </div>
    </section>
  );
}
