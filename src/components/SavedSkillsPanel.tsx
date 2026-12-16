import { useEffect, useRef, useState, type FormEvent } from 'react';
import { SKILL_KINDS, type SavedSkill, type SavedSkillResult, type SkillKind } from '../../electron/savedSkills';
import { api } from '../lib/api';
import { SectionHeader } from './ui/SectionHeader';

const labels: Record<SkillKind, string> = {
  review_checklist: 'Review checklist',
  export_preset: 'Export preset',
  feedback_labels: 'Feedback labels',
};

export function SavedSkillsPanel({ projectId }: { projectId: string }) {
  const [skills, setSkills] = useState<SavedSkill[]>([]);
  const [name, setName] = useState('');
  const [kind, setKind] = useState<SkillKind>('review_checklist');
  const [items, setItems] = useState('');
  const [preview, setPreview] = useState<Extract<SavedSkillResult, { status: 'preview' }> | null>(null);
  const [output, setOutput] = useState<Extract<SavedSkillResult, { status: 'executed' }> | null>(null);
  const [message, setMessage] = useState('');
  const [busy, setBusy] = useState(false);
  const epoch = useRef(0);

  useEffect(() => {
    const refresh = async () => {
      const current = ++epoch.current;
      setSkills([]);
      setPreview(null);
      setOutput(null);
      setMessage('');
      setName('');
      setItems('');
      setBusy(false);
      const rows = await api.skills.list().catch(() => []);
      if (current === epoch.current) setSkills(rows);
    };
    void refresh();
    api.on('auth:account', refresh);
    return () => { ++epoch.current; api.off('auth:account', refresh); };
  }, []);

  const create = async (event: FormEvent) => {
    event.preventDefault();
    const current = epoch.current;
    setBusy(true);
    const result = await api.skills.create({ name, kind, items: items.split('\n').map(item => item.trim()).filter(Boolean) })
      .catch(() => ({ ok: false, reason: 'Could not save this skill.' } as const));
    if (current !== epoch.current) return;
    if (result.ok) {
      setSkills(rows => [...rows, result.skill]);
      setName('');
      setItems('');
    }
    setMessage(result.ok ? 'Saved locally.' : result.reason);
    setBusy(false);
  };

  const invoke = async (selector: { skillId: string } | { previewId: string }) => {
    const current = epoch.current;
    setBusy(true);
    setMessage('');
    setPreview(null);
    setOutput(null);
    const result = await api.actions.execute({
      version: 1, tool: 'run_saved_skill', arguments: { ...selector, inputs: { projectId } },
    }).catch(() => ({ status: 'unavailable', reason: 'Could not run this skill.' } as const));
    if (current !== epoch.current) return;
    if (result.status === 'preview' && 'previewId' in result) setPreview(result);
    else if (result.status === 'executed') setOutput(result);
    else setMessage(('reason' in result ? result.reason : undefined) ?? 'Saved skill unavailable.');
    setBusy(false);
  };

  const view = preview?.preview ?? output?.output;
  const buttonClass = 'rounded border border-border-subtle px-2 py-1 text-meta hover:bg-surface-hover disabled:opacity-50';
  return (
    <section className="space-y-3">
      <SectionHeader label="Saved skills" />
      <form onSubmit={create} className="grid max-w-md gap-2 text-sm">
        <label>Skill name <input className="rounded border border-border-subtle bg-transparent px-2" required maxLength={80} value={name} onChange={e => setName(e.target.value)} /></label>
        <label>Workflow <select className="rounded border border-border-subtle bg-surface px-2" value={kind} onChange={e => setKind(e.target.value as SkillKind)}>
          {SKILL_KINDS.map(option => <option key={option} value={option}>{labels[option]}</option>)}
        </select></label>
        <label>Items (one per line)
          <textarea className="block w-full rounded border border-border-subtle bg-transparent px-2" required rows={3} maxLength={1932} value={items} onChange={e => setItems(e.target.value)} />
        </label>
        <button type="submit" className={buttonClass + ' justify-self-start'} disabled={busy}>Save skill</button>
      </form>
      <ul className="space-y-1">
        {skills.map(skill => <li key={skill.id} className="flex items-center gap-2 text-sm">
          <span>{skill.name} · {labels[skill.kind]}</span>
          <button type="button" className={buttonClass} disabled={busy} onClick={() => void invoke({ skillId: skill.id })}>Preview</button>
        </li>)}
      </ul>
      {view && <div className="space-y-1 rounded border border-border-subtle p-2 text-sm">
        <p>{preview ? 'Action preview' : 'Skill result'}: {labels[view.skill.kind]} for {view.projectName}</p>
        <p className="text-meta text-muted-fg">Input: Studio project · Permission: read project only</p>
        <ul className="list-inside list-disc">{view.skill.items.map((item, index) => <li key={index}>{item}</li>)}</ul>
        {preview && <button type="button" className={buttonClass} disabled={busy} onClick={() => void invoke({ previewId: preview.previewId })}>Run skill</button>}
      </div>}
      {message && <p role="status" className="text-meta text-muted-fg">{message}</p>}
    </section>
  );
}
