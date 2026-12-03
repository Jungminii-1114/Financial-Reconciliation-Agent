import React, { useEffect, useRef, useState } from 'react';
import {
  Activity, ArrowRight, Bot, Check, CircleAlert, CircleCheck, CircleDashed, CircleMinus, CircleX, Clock, Database,
  FileCheck, FileSpreadsheet, FileText, GitBranch, Landmark, ListChecks, LoaderCircle, Minus, Play, Receipt,
  RefreshCw, RotateCcw, Scale, ShieldCheck, TriangleAlert, Undo2, User, UserCheck, Zap,
} from 'lucide-react';
import './live.css';

/* ───────────────────────── API types ───────────────────────── */

type Action = 'start' | 'run' | 'approve' | 'interrupt' | 'resume' | 'advance';
type Scenario = { id: string; title: string; description: string; case_id: string };
type Transaction = { transaction_id: string; amount_krw: number; status: string; external_id?: string };
type Audit = {
  call_id: string; run_id: string; tool_name: string; session_id: string; started_at: string;
  status: string; elapsed_ms: number | null; code: string | null;
};
type Operation = { operation_id: string; input_version: number; state: string; result_ref: string; committed_at?: string };
type Approval = { approval_id: string; input_version: number; granted_by: string; status: string; expires_at: string };
type Decision = {
  outcome: string; reason: string; decision_id: string; result_ref: string | null; draft_id: string | null;
  operation_id?: string | null; evidence_ref?: string; input_version?: number;
};
type Evaluation = { passed: boolean; expected_outcome?: string; observed_outcome?: string; checks: Record<string, boolean> };
type EvidenceRow = { ref: string; amount_krw: number; status: string };
type ModelEvidence =
  | { evidence_ref: string; kind: 'batch' }
  | { evidence_ref: string; kind: 'transaction'; transaction_id: string; issue_codes: string[];
      internal: EvidenceRow | null; external: EvidenceRow[]; external_count: number };
type ModelExplanation = {
  status: 'VERIFIED' | 'DISAGREEMENT' | 'FALLBACK' | 'LEGACY_ACTION_ONLY';
  action: string | null; rule_action?: string; rule_reason?: string; error?: string;
  binding?: { case_id: string; batch_id: string; input_version: number; as_of: string };
  summary?: { internal_count: number; external_count: number; matched_count: number; ingestion_complete: boolean;
              cutoff_at: string | null; internal_total_krw: number; external_total_krw: number };
  reason_codes?: string[]; next_checks?: string[]; evidence?: ModelEvidence[];
};
type Trial = {
  trial_id: string; batch_id: string; run_id: string; as_of: string;
  input_version: number; input_digest: string; processing_state: string;
  summary: {
    internal_count: number; external_count: number;
    ingestion_complete: boolean; matched_count: number;
    mismatched_ids: string[]; missing_external_ids: string[]; unexpected_external_ids: string[];
    duplicate_transaction_ids: string[]; unsettled_transaction_ids: string[];
  };
  internal_total_krw: number; external_total_krw: number; internal: Transaction[]; external: Transaction[];
  decision: Decision | null; evaluation: Evaluation | null;
  operations: Operation[]; approvals: Approval[];
  result_count: number; decision_count: number; audit: Audit[]; budget: { used: number; max_attempts: number };
  model_advice: string | null; model_explanation: ModelExplanation | null;
  recovery_hold: { reason: string; next_step: string } | null; approval_block: string | null;
};
type CaseState = Scenario & {
  stage: string; available: Action[]; revision: string; model: string | null;
} & (Trial | { trial_id: null });
type ActionResult = { status: string; exit_code?: number; recovery?: string; reason?: string };
type LiveTrial = CaseState & Trial;
type Tone = 'ok' | 'warn' | 'danger' | 'info' | 'neutral';

/* ───────────────────────── Copy ───────────────────────── */

const ORDER = ['after_commit', 'before_commit', 'delayed_arrival', 'amount_swap', 'clean'];
const FAULT_CASES = new Set(['after_commit', 'before_commit']);
const WRITE_TOOLS = new Set(['execute_reprocess', 'prepare_escalation']);

const stageLabel: Record<string, string> = {
  NEW: '실행 전', READY: '조사 준비', PAUSED_FOR_APPROVAL: '승인 대기', APPROVED: '실행 대기',
  INTERRUPTED: '실행 중단', FINAL: '판정 기록 완료',
};
const outcomeLabel: Record<string, string> = {
  REPROCESSED: '재처리 완료', WAITING_FOR_INPUT: '자료 도착 대기', ESCALATED: '담당자 이관',
};
const outcomeAction: Record<string, string> = { REPROCESSED: 'REPROCESS', WAITING_FOR_INPUT: 'WAIT', ESCALATED: 'ESCALATE' };
const outcomeMeaning: Record<string, string> = {
  REPROCESSED: '승인된 재처리가 DB에 반영됐고, 그 결과로 최종 결정을 기록했습니다.',
  WAITING_FOR_INPUT: '정산 자료가 모두 도착할 때까지 기다리기로 판정했습니다. 업무 쓰기는 없습니다.',
  ESCALATED: '거래별 불일치를 담당자가 검토하도록 로컬 이관 초안을 남겼습니다. 재처리는 하지 않습니다.',
};
const reasonLabel: Record<string, string> = {
  INPUT_NOT_COMPLETE: '정산 자료가 모두 도착하지 않았습니다.',
  TRANSACTION_MISMATCH: '거래별 대사 결과에 불일치가 있습니다.',
  CUTOFF_PASSED: '재처리 마감 시각이 지났습니다.',
  VERIFIED_COMMITTED_EFFECT: 'DB에 반영된 거래별 결과와 승인 사용을 확인했습니다.',
  RECOVERED_COMMITTED_EFFECT: '재처리 호출 없이 기존 작업과 거래별 결과를 확인했습니다.',
  VERIFIED_EXISTING_EFFECT: '이미 반영된 거래별 결과를 확인했습니다.',
  ADVISOR_DISAGREEMENT: '모델 제안과 코드 판정이 달라 검토가 필요합니다.',
  BATCH_NOT_ELIGIBLE: '재처리 사전 조건을 다시 확인해야 합니다.',
};
const actionLabel: Record<Action, string> = {
  start: '사례 조사 시작', run: '재처리 실행', approve: '재처리 승인',
  interrupt: '실행 중 프로세스 종료', resume: '새 세션에서 복구', advance: '지연 자료 반영 및 재조사',
};
const errors: Record<string, string> = {
  STATE_CHANGED: '다른 요청에서 상태가 바뀌었습니다. 최신 관측을 다시 읽은 뒤 조작하세요.',
  RUN_BUSY: '이 사례의 작업이 아직 진행 중입니다. 잠시 후 최신 상태를 다시 읽으세요.',
  ACTION_UNAVAILABLE: '현재 단계에서 허용되지 않는 조작입니다.',
  MODEL_UNAVAILABLE: '설치된 Ollama 모델과 로컬 서버를 확인하세요.',
  WORKER_TIMEOUT: '작업 시간이 초과되었습니다. 반영 상태를 확인한 뒤 다음 단계를 선택하세요.',
  EFFECT_UNKNOWN: '현재 작업의 반영 여부를 확인하지 못했습니다.',
  FAULT_NOT_OBSERVED: '예상한 프로세스 종료가 관측되지 않았습니다. 저장된 상태를 확인하세요.',
  NOT_CONNECTED: 'Python 서버에 연결하지 못했습니다.',
};
const checkLabels: Record<string, string> = {
  durable_decision: '저장된 최종 결정', decision_snapshot: '입력 시점·버전 일치',
  expected_outcome: '독립 업무 판정 일치', single_bound_effect: '대상 작업 1건',
  consumed_bound_approval: '승인 사용과 작업 연결', exact_result_rows: '거래별 결과 행 일치',
  no_effect_for_decision_snapshot: '이 입력에 대한 재처리 0건',
};

const won = new Intl.NumberFormat('ko-KR');
function kst(at: string) {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false,
  }).formatToParts(new Date(at));
  const p = (t: string) => parts.find(x => x.type === t)?.value ?? '';
  return `${p('year')}-${p('month')}-${p('day')} ${p('hour')}:${p('minute')} KST`;
}
const short = (value: string, head = 10, tail = 6) => value.length > head + tail + 3 ? `${value.slice(0, head)}…${value.slice(-tail)}` : value;

async function getJSON<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.headers.get('Content-Type')?.includes('application/json')) throw new Error('NOT_CONNECTED');
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'LOCAL_RUNTIME_ERROR');
  return data;
}

/* ───────────────────────── Derivations from the observed case ───────────────────────── */

type SessionGroup = {
  id: string; run_id: string; calls: Audit[]; index: number;
  role: 'investigate' | 'execute' | 'interrupted' | 'recovery' | 'escalate';
  reads: number; writes: number; reserved: number;
};
const roleLabel: Record<SessionGroup['role'], string> = {
  investigate: '조사 세션', execute: '실행 세션', interrupted: '중단된 실행 세션',
  recovery: '복구 세션', escalate: '이관 세션',
};

function sessions(audit: Audit[]): SessionGroup[] {
  const groups: SessionGroup[] = [];
  for (const call of audit) {
    let group = groups.find(item => item.id === call.session_id);
    if (!group) {
      group = { id: call.session_id, run_id: call.run_id, calls: [], index: groups.length + 1, role: 'investigate', reads: 0, writes: 0, reserved: 0 };
      groups.push(group);
    }
    group.calls.push(call);
  }
  for (const group of groups) {
    group.writes = group.calls.filter(call => WRITE_TOOLS.has(call.tool_name)).length;
    group.reads = group.calls.length - group.writes;
    group.reserved = group.calls.filter(call => call.status === 'RESERVED').length;
    if (group.calls[0]?.tool_name === 'get_operation') group.role = 'recovery';
    else if (group.reserved) group.role = 'interrupted';
    else if (group.calls.some(call => call.tool_name === 'execute_reprocess')) group.role = 'execute';
    else if (group.calls.some(call => call.tool_name === 'prepare_escalation')) group.role = 'escalate';
  }
  return groups;
}

function proposedAction(trial: LiveTrial) {
  if (trial.decision) return outcomeAction[trial.decision.outcome] ?? trial.decision.outcome;
  if (['PAUSED_FOR_APPROVAL', 'APPROVED', 'INTERRUPTED'].includes(trial.stage)) return 'REPROCESS';
  return null;
}

type Step = { key: string; label: string; status: 'done' | 'current' | 'todo' | 'skip' | 'alert'; note: string };
function steps(trial: LiveTrial | null, stage: string): Step[] {
  if (!trial) {
    return ['사례 조사', '조치 제안', '승인 기록', '업무 반영', '최종 결정', '독립 검증'].map((label, i) => ({
      key: label, label, status: i === 0 ? 'current' : 'todo', note: i === 0 ? '대기' : '',
    }));
  }
  const action = proposedAction(trial);
  const needsApproval = action === 'REPROCESS';
  const approval = trial.approvals.filter(a => a.input_version === trial.input_version).at(-1);
  const ops = trial.operations.filter(o => o.input_version === trial.input_version);
  const interrupted = stage === 'INTERRUPTED';
  return [
    { key: 'investigate', label: '사례 조사', status: 'done', note: `입력 v${trial.input_version}` },
    { key: 'propose', label: '조치 제안', status: action ? 'done' : 'current', note: action ?? '조사 대기' },
    {
      key: 'approve', label: '승인 기록',
      status: !needsApproval ? 'skip' : approval ? 'done' : stage === 'PAUSED_FOR_APPROVAL' ? 'current' : 'todo',
      note: !needsApproval ? '해당 없음' : approval ? (approval.status === 'CONSUMED' ? '사용됨' : '기록됨') : '대기',
    },
    {
      key: 'effect', label: '업무 반영',
      status: !needsApproval ? 'skip' : ops.length ? 'done' : interrupted ? 'alert' : stage === 'APPROVED' ? 'current' : 'todo',
      note: !needsApproval ? (action === 'ESCALATE' ? '이관 초안만' : '쓰기 없음') : ops.length ? `작업 ${ops.length}건` : interrupted ? '미반영' : '대기',
    },
    {
      key: 'decide', label: '최종 결정',
      status: trial.decision ? 'done' : interrupted ? 'alert' : 'todo',
      note: trial.decision ? (outcomeLabel[trial.decision.outcome] ?? trial.decision.outcome) : interrupted ? '복구 필요' : '',
    },
    {
      key: 'verify', label: '독립 검증',
      status: trial.evaluation ? (trial.evaluation.passed ? 'done' : 'alert') : 'todo',
      note: trial.evaluation ? (trial.evaluation.passed ? '통과' : '실패') : '결과 없음',
    },
  ];
}

function nextHint(action: Action | undefined, state: CaseState): string {
  switch (action) {
    case 'start': return '합성 사건을 별도 업무 DB에 적재하고 조사 세션을 실행합니다.';
    case 'run': return state.stage === 'READY'
      ? '조사 세션을 실행해 거래를 대조하고 조치를 제안합니다.'
      : '새 세션이 사전 조건을 다시 확인한 뒤 재처리를 실행합니다.';
    case 'approve': return '승인 대상과 입력 버전을 확인하고 승인 레코드를 남깁니다. 업무 쓰기는 일어나지 않습니다.';
    case 'interrupt': return state.id === 'after_commit'
      ? '재처리 작업이 DB 커밋 직후 응답 없이 종료됩니다. 기대 종료 코드 exit 72.'
      : '재처리 작업이 DB 커밋 직전에 종료됩니다. 기대 종료 코드 exit 71.';
    case 'resume': return '새 세션이 get_operation으로 반영 여부를 먼저 확인하고, 필요한 경우에만 실행합니다.';
    case 'advance': return '업무 시각을 5분 진행해 지연 자료를 반영하고, 입력 v2로 새 조사를 실행합니다.';
    default: return '현재 입력에 대한 결정이 기록됐습니다. 다른 조건을 보려면 새 실험을 시작하세요.';
  }
}

/* ───────────────────────── Shared helpers for the report ───────────────────────── */

type Issue = '금액 불일치' | '미도착' | '예상 외' | '중복' | '미정산';
function issues(trial: LiveTrial) {
  const s = trial.summary;
  const flag = new Map<string, Issue>();
  for (const id of s.unsettled_transaction_ids) flag.set(id, '미정산');
  for (const id of s.duplicate_transaction_ids) flag.set(id, '중복');
  for (const id of s.unexpected_external_ids) flag.set(id, '예상 외');
  for (const id of s.missing_external_ids) flag.set(id, '미도착');
  for (const id of s.mismatched_ids) flag.set(id, '금액 불일치');
  const ids = [...new Set([...trial.internal, ...trial.external].map(r => r.transaction_id))].sort();
  return { flag, ids, flagged: ids.filter(id => flag.has(id)) };
}
const issueTone = (issue?: Issue): Tone => !issue ? 'ok' : issue === '금액 불일치' || issue === '미정산' ? 'warn' : 'danger';
const signed = (n: number) => `${n > 0 ? '+' : n < 0 ? '−' : ''}${won.format(Math.abs(n))}`;
const pct = (part: number, whole: number) => whole ? `${Math.round((part / whole) * 1000) / 10}%` : '—';

/* ───────────────────────── App ───────────────────────── */

export default function LiveApp() {
  const initial = new URLSearchParams(location.search).get('case') || 'after_commit';
  const [selected, select] = useState(initial);
  const [scenarios, setScenarios] = useState<Scenario[]>([]);
  const [overview, setOverview] = useState<Record<string, { stage: string; outcome?: string }>>({});
  const [state, setState] = useState<CaseState | null>(null);
  const [busy, setBusy] = useState<Action | 'load' | null>('load');
  const [error, setError] = useState('');
  const [last, setLast] = useState<(ActionResult & { action: Action; at: number }) | null>(null);
  const [confirming, setConfirming] = useState(false);
  const dialog = useRef<HTMLDialogElement>(null);
  const cancelButton = useRef<HTMLButtonElement>(null);
  const sequence = useRef(0);
  const pending = useRef(false);

  const remember = (fresh: CaseState) => {
    setState(fresh);
    setOverview(prev => ({ ...prev, [fresh.id]: { stage: fresh.stage, outcome: fresh.trial_id ? (fresh as LiveTrial).decision?.outcome : undefined } }));
  };

  const fetchCase = async (id: string) => {
    const ticket = ++sequence.current;
    setBusy('load');
    setError('');
    try {
      const fresh = await getJSON<CaseState>(`/api/cases/${id}`);
      if (ticket === sequence.current) remember(fresh);
    } catch (err) {
      if (ticket === sequence.current) setError((err as Error).message);
    } finally {
      if (ticket === sequence.current) setBusy(null);
    }
  };

  useEffect(() => {
    getJSON<{ scenarios: Scenario[] }>('/api/workspace').then(result => {
      const sorted = [...result.scenarios].sort((a, b) => ORDER.indexOf(a.id) - ORDER.indexOf(b.id));
      setScenarios(sorted);
      const id = sorted.some(item => item.id === initial) ? initial : 'after_commit';
      select(id);
      fetchCase(id);
      for (const item of sorted) {
        if (item.id === id) continue;
        getJSON<CaseState>(`/api/cases/${item.id}`).then(other => setOverview(prev => ({
          ...prev, [other.id]: prev[other.id] ?? { stage: other.stage, outcome: other.trial_id ? (other as LiveTrial).decision?.outcome : undefined },
        }))).catch(() => undefined);
      }
    }).catch(() => {
      setError('NOT_CONNECTED');
      setBusy(null);
    });
  }, []);

  useEffect(() => {
    if (confirming && !dialog.current?.open) {
      dialog.current?.showModal();
      cancelButton.current?.focus();
    } else if (!confirming && dialog.current?.open) dialog.current.close();
  }, [confirming]);

  const pick = (id: string) => {
    if (pending.current || id === selected) return;
    select(id);
    setState(null);
    setLast(null);
    setConfirming(false);
    const url = new URL(location.href);
    url.searchParams.set('case', id);
    history.replaceState(null, '', url);
    fetchCase(id);
  };

  async function act(action: Action) {
    if (pending.current || !state || !state.available.includes(action)) return;
    pending.current = true;
    setConfirming(false);
    setBusy(action);
    setLast(null);
    setError('');
    try {
      const result = await getJSON<{ case: CaseState; last_action: ActionResult }>(
        `/api/cases/${state.id}/actions`, {
          method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workspace': 'local-mvp' },
          body: JSON.stringify({ action, revision: state.revision }),
        });
      remember(result.case);
      setLast({ ...result.last_action, action, at: Date.now() });
    } catch (err) {
      // Never resend the write: report the failure and re-read what the server actually stored.
      const code = (err as Error).message;
      try {
        remember(await getJSON<CaseState>(`/api/cases/${state.id}`));
      } catch {
        // Keep the last observed case visible if the server is unavailable.
      }
      setError(code);
    } finally {
      setBusy(null);
      pending.current = false;
    }
  }

  const trial = state?.trial_id ? state as LiveTrial : null;
  const working = busy !== null && busy !== 'load';
  const primary: Action | undefined = state
    ? (trial ? state.available.find(a => a !== 'start') : state.available.includes('start') ? 'start' : undefined)
    : undefined;
  const canRestart = !!trial && !!state?.available.includes('start');
  const descriptor = scenarios.find(item => item.id === selected);

  const actions = state && <div className="wb-actions">
    {primary && <ActionButton action={primary} busy={busy === primary} disabled={busy !== null}
      onClick={() => primary === 'approve' ? setConfirming(true) : act(primary)} />}
    {canRestart && <button className="wb-btn ghost" disabled={busy !== null} onClick={() => act('start')}
      title="새 trial을 적재합니다. 이전 실험 기록은 보존됩니다.">
      {busy === 'start' ? <LoaderCircle size={15} className="wb-spin" /> : <RotateCcw size={15} />} 새 실험
    </button>}
  </div>;

  return (
    <div className="wb">
      {/* ── Pane 1 · case navigation ── */}
      <aside className="wb-nav" aria-label="사례 탐색">
        <header className="wb-brand">
          <span className="wb-brand-mark"><ShieldCheck size={16} /></span>
          <strong>대사 워크벤치</strong>
        </header>
        <div className="wb-nav-tabs" aria-hidden="true"><span className="on">사례</span><span>로컬 MVP</span></div>
        <nav className="wb-cases">
          {scenarios.length > 0 && <div className="wb-nav-label">P0 시연</div>}
          {scenarios.map((item, i) => {
            const info = overview[item.id];
            return <React.Fragment key={item.id}>
              {i === 1 && <div className="wb-nav-label">비교 경로</div>}
              <button className={`wb-case ${selected === item.id ? 'is-on' : ''}`} onClick={() => pick(item.id)}
                aria-current={selected === item.id ? 'page' : undefined} disabled={working}>
                <FileText size={16} className="wb-case-icon" />
                <span className="wb-case-text">
                  <span className="wb-case-title">{item.title}</span>
                  <span className="wb-case-meta"><StageDot stage={info?.stage} outcome={info?.outcome} />
                    {info ? (info.outcome ? outcomeLabel[info.outcome] : stageLabel[info.stage]) : '…'}</span>
                </span>
              </button>
            </React.Fragment>;
          })}
        </nav>
        <footer className="wb-nav-foot">
          <span className={`wb-live ${scenarios.length ? 'on' : ''}`} />
          {scenarios.length ? '로컬 Python · SQLite' : '서버 확인 중'}
        </footer>
      </aside>

      {/* ── Pane 2 · report document ── */}
      <main className="wb-doc" aria-busy={busy !== null}>
        <header className="wb-doc-bar">
          <FileCheck size={18} className="wb-doc-icon" />
          <strong className="wb-doc-name">{state ? `${state.case_id}_대사검토` : '대사검토'}</strong>
          {state && <span className={`wb-doc-status ${stageTone(state.stage, trial?.decision?.outcome)}`}>
            {state.stage === 'FINAL' ? <Check size={14} /> : <Clock size={14} />}
            {state.stage === 'FINAL' ? '판정 기록됨' : stageLabel[state.stage] ?? state.stage}
          </span>}
          <button className="wb-icon" aria-label="최신 상태 다시 읽기" title="최신 상태 다시 읽기"
            onClick={() => fetchCase(selected)} disabled={busy !== null || !scenarios.length}>
            <RefreshCw size={15} className={busy === 'load' ? 'wb-spin' : ''} />
          </button>
        </header>
        <div className="wb-doc-sub">
          <strong>금융 대사 Agent</strong>
          <span>합성 내부 거래 · 외부 정산 · 업무 DB · 호출 원장 · 독립 SQL 검증에서 생성</span>
        </div>

        {error && <div className={`wb-banner ${error === 'NOT_CONNECTED' ? 'danger' : 'warn'}`} role="alert">
          <CircleAlert size={17} />
          <div>
            <strong>{errors[error] || '실행 중 오류가 발생했습니다.'}</strong> <code>{error}</code>
            {error === 'NOT_CONNECTED'
              ? <p>저장소에서 <code>python3.11 scripts/web.py</code>를 실행하고 표시되는 주소를 여세요.</p>
              : <p>요청은 자동으로 다시 보내지 않습니다. 화면에는 서버에서 다시 읽은 최신 관측을 표시합니다.</p>}
          </div>
          {['STATE_CHANGED', 'RUN_BUSY', 'WORKER_TIMEOUT'].includes(error) &&
            <button className="wb-btn ghost" onClick={() => fetchCase(selected)} disabled={busy !== null}>다시 읽기</button>}
        </div>}

        <article className="wb-paper">
          <h1 className="wb-title">대사 검토 요약</h1>
          <p className="wb-period">
            {state?.title || descriptor?.title || '금융 대사 Agent'}
            {trial && <> · 업무 시각 {kst(trial.as_of)} · 입력 <strong>v{trial.input_version}</strong> <Ref value={trial.input_digest} /></>}
          </p>

          {state && !trial && <div className="wb-empty">
            <span className="wb-empty-mark"><Database size={22} /></span>
            <h2>이 사례는 아직 실행 전입니다</h2>
            <p>합성 사건 <code>{state.case_id}</code>를 별도 업무 DB에 적재한 뒤 조사 세션을 실행합니다.</p>
            <ScenarioScript id={state.id} />
          </div>}

          {trial && <>
            <Kpis trial={trial} />

            <section className="wb-section" aria-labelledby="sec-state">
              <h2 id="sec-state" className="wb-h2">처리 상태</h2>
              <ol className="wb-flow" aria-label="처리 단계">
                {steps(trial, trial.stage).map(step => <li key={step.key} className={`wb-step ${step.status}`}
                  aria-current={step.status === 'current' ? 'step' : undefined}>
                  <span className="wb-step-mark"><StepIcon status={step.status} /></span>
                  <span className="wb-step-label">{step.label}</span>
                  <span className="wb-step-note">{step.note}</span>
                </li>)}
              </ol>
              <StatusBoard trial={trial} last={last} />
              {trial.recovery_hold && <div className="wb-banner warn" role="status">
                <CircleAlert size={17} />
                <div><strong>반영 여부 미확정 · 담당자 확인</strong>
                  <p>기존 작업 상태를 확인할 수 없어 재처리가 보류됐습니다. <code>{trial.recovery_hold.reason}</code></p></div>
              </div>}
              {trial.approval_block && <div className="wb-banner warn" role="status">
                <CircleAlert size={17} />
                <div><strong>재승인이 필요합니다</strong>
                  <p>유효한 승인 기록을 받은 뒤 같은 작업의 저장 여부를 다시 확인합니다. <code>{trial.approval_block}</code></p></div>
              </div>}
              {trial.stage === 'INTERRUPTED' && !trial.recovery_hold && <InterruptNote trial={trial} last={last} />}
              <RecoverySummary trial={trial} />
              <VersionNote trial={trial} />
            </section>

            <section className="wb-section" aria-labelledby="sec-match">
              <h2 id="sec-match" className="wb-h2">거래 대조 결과</h2>
              <MatchTable trial={trial} />
            </section>

            <section className="wb-section" aria-labelledby="sec-exc">
              <h2 id="sec-exc" className="wb-h2 muted">예외 상세</h2>
              <Exceptions trial={trial} />
            </section>

            <section className="wb-section" aria-labelledby="sec-verify">
              <h2 id="sec-verify" className="wb-h2">판정 · 독립 검증</h2>
              <DecisionPanel trial={trial} />
            </section>

            <section className="wb-section" id="audit" aria-labelledby="sec-ledger">
              <h2 id="sec-ledger" className="wb-h2">세션별 도구 호출 원장</h2>
              <Ledger trial={trial} />
            </section>
          </>}
        </article>
      </main>

      {/* ── Pane 3 · agent review ── */}
      <aside className="wb-review" aria-label="Agent 검토">
        <header className="wb-review-bar">
          <strong>Agent 검토</strong>
          <span className="wb-review-mode"><Activity size={13} /> {state?.model ? `모델 제안 · ${state.model}` : '결정적 규칙 R0'}</span>
        </header>
        <div className="wb-review-body">
          {state && <div className="wb-msg">
            <span className="wb-avatar user"><User size={15} /></span>
            <div className="wb-msg-text">
              <span className="wb-msg-who">조사 요청 · 사례 정의</span>
              <p><code>{state.case_id}</code> 배치의 내부 거래와 외부 정산을 대조하고, 빠진 거래·불일치·중복을 확인한 뒤
                WAIT · ESCALATE · REPROCESS 중 하나를 제안하세요.</p>
              <p className="wb-msg-note">{state.description}</p>
            </div>
          </div>}

          {state && <div className="wb-msg">
            <span className="wb-avatar agent"><Bot size={15} /></span>
            <div className="wb-msg-text">
              <span className="wb-msg-who">하네스 관측 요약 · 저장된 기록에서 생성</span>
              {trial ? <>
                <p>{summarySentence(trial)}</p>
                <h3>주요 발견</h3>
                <ul className="wb-findings">{findings(trial).map((f, i) => <li key={i} className={f.tone}>{f.text}</li>)}</ul>
              </> : <p>아직 조사 세션이 실행되지 않았습니다. 저장된 거래·호출 기록이 없습니다.</p>}
              <h3>다음 단계</h3>
              <p>{nextHint(primary, state)}</p>
              {actions}
              {working && <p className="wb-working" role="status"><LoaderCircle size={14} className="wb-spin" />
                {actionLabel[busy as Action]} 요청을 처리하는 중입니다. 다른 조작은 잠시 잠깁니다.</p>}
              {last && trial && <LastAction last={last} trial={trial} />}
            </div>
          </div>}

          {trial?.model_explanation && <ModelReview advice={trial.model_explanation} />}
          {trial && <Sources trial={trial} />}
          {trial && <Results trial={trial} />}
        </div>
      </aside>

      <dialog ref={dialog} className="wb-dialog" aria-labelledby="approval-title" aria-describedby="approval-desc"
        onCancel={() => setConfirming(false)} onClose={() => setConfirming(false)}>
        {trial && <form method="dialog" onSubmit={event => { event.preventDefault(); act('approve'); }}>
          <header>
            <span className="wb-dialog-mark"><UserCheck size={19} /></span>
            <div>
              <h2 id="approval-title">재처리 승인 기록</h2>
              <p id="approval-desc">승인은 실행이 아닙니다. 승인 레코드만 생성되고 업무 DB 작업은 0건으로 유지됩니다.</p>
            </div>
          </header>
          <dl className="wb-dialog-facts">
            <div><dt>승인 대상</dt><dd><code>{trial.case_id}</code> · <code>{trial.batch_id}</code></dd></div>
            <div><dt>입력 버전</dt><dd><strong>v{trial.input_version}</strong> <Ref value={trial.input_digest} /></dd></div>
            <div><dt>업무 시각</dt><dd>{kst(trial.as_of)}</dd></div>
            <div><dt>제안 조치</dt><dd><span className="wb-tag info">REPROCESS</span> 거래 {trial.summary.matched_count}/{trial.summary.internal_count}건 일치 · {trial.summary.ingestion_complete ? '자료 수신 완료' : '자료 미완'}</dd></div>
            <div><dt>기록자</dt><dd>로컬 합성 실험 운영자 <small>(서버 지정 ID)</small></dd></div>
            <div><dt>승인 후 다음 조작</dt><dd><ArrowRight size={13} /> {FAULT_CASES.has(trial.id) ? actionLabel.interrupt : actionLabel.run}</dd></div>
          </dl>
          <footer>
            <button type="button" ref={cancelButton} className="wb-btn ghost" onClick={() => setConfirming(false)}>취소</button>
            <button type="submit" className="wb-btn approve" disabled={busy !== null}><UserCheck size={15} /> 승인 기록</button>
          </footer>
        </form>}
      </dialog>
    </div>
  );
}

/* ───────────────────────── Review panel content ───────────────────────── */

function summarySentence(trial: LiveTrial) {
  const { ids, flagged } = issues(trial);
  const base = `거래 ${ids.length}건을 대조했습니다. ${flagged.length ? `${flagged.length}건이 검토 대상입니다.` : '모든 거래가 일치합니다.'}`;
  if (trial.stage === 'INTERRUPTED') return `${base} 실행이 중단돼 반영 여부를 먼저 확인해야 합니다.`;
  if (trial.decision) return `${base} 현재 입력에 대한 결정은 ‘${outcomeLabel[trial.decision.outcome] ?? trial.decision.outcome}’입니다.`;
  return base;
}

function findings(trial: LiveTrial): { text: string; tone: Tone }[] {
  const s = trial.summary;
  const { ids, flagged } = issues(trial);
  const diff = trial.external_total_krw - trial.internal_total_krw;
  const out: { text: string; tone: Tone }[] = [];
  out.push({ text: `거래 ${s.matched_count}/${ids.length}건 일치 (${pct(s.matched_count, ids.length)}).`, tone: flagged.length ? 'neutral' : 'ok' });
  if (s.mismatched_ids.length) out.push({ text: `금액 불일치 ${s.mismatched_ids.length}건: ${s.mismatched_ids.join(', ')}.`, tone: 'warn' });
  if (s.missing_external_ids.length) out.push({ text: `외부 정산 미도착 ${s.missing_external_ids.length}건: ${s.missing_external_ids.join(', ')}.`, tone: 'warn' });
  if (s.duplicate_transaction_ids.length) out.push({ text: `중복 ${s.duplicate_transaction_ids.length}건: ${s.duplicate_transaction_ids.join(', ')}.`, tone: 'warn' });
  if (s.unexpected_external_ids.length) out.push({ text: `예상 외 외부 기록 ${s.unexpected_external_ids.length}건.`, tone: 'warn' });
  if (s.unsettled_transaction_ids.length) out.push({ text: `미정산 ${s.unsettled_transaction_ids.length}건.`, tone: 'warn' });
  out.push({
    text: diff === 0
      ? (flagged.length ? '합계 차이 0원이지만 거래별로는 어긋납니다. 합계만으로는 이상이 드러나지 않습니다.' : '합계 차이 0원.')
      : `합계 차이 ${signed(diff)}원 (외부 − 내부).`,
    tone: diff === 0 && !flagged.length ? 'ok' : 'warn',
  });
  const action = proposedAction(trial);
  if (action) out.push({ text: `제안 조치 ${action}.`, tone: 'info' });
  const approval = trial.approvals.filter(a => a.input_version === trial.input_version).at(-1);
  if (action === 'REPROCESS') out.push({
    text: approval ? `운영자 승인 레코드 ${approval.status === 'CONSUMED' ? '사용됨' : '기록됨'}.` : '운영자 승인 전 · 업무 쓰기 없음.',
    tone: approval ? 'ok' : 'info',
  });
  if (trial.stage === 'INTERRUPTED') out.push({
    text: trial.operations.length
      ? `실행 중단 · DB에는 작업 ${trial.operations.length}건이 커밋돼 있고 최종 결정은 없습니다.`
      : '실행 중단 · 커밋 전에 종료돼 DB 작업 0건입니다.',
    tone: 'warn',
  });
  const groups = sessions(trial.audit);
  const recovery = groups.find(g => g.role === 'recovery');
  if (recovery) out.push({
    text: `복구 세션: ${recovery.calls.map(c => c.tool_name).join(' → ')} · 쓰기 ${recovery.writes}회.`,
    tone: 'ok',
  });
  if (trial.evaluation) out.push({
    text: trial.evaluation.passed ? `독립 SQL 검증 ${Object.keys(trial.evaluation.checks).length}개 검사 통과.` : '독립 SQL 검증 실패.',
    tone: trial.evaluation.passed ? 'ok' : 'danger',
  });
  return out;
}

function SourceRow({ icon, name, meta, status }: { icon: React.ReactNode; name: string; meta: string; status: Tone | 'skip' }) {
  return <li className="wb-source">
    <span className="wb-source-icon">{icon}</span>
    <span className="wb-source-text"><strong>{name}</strong><small>{meta}</small></span>
    <span className={`wb-source-status ${status}`} aria-label={status === 'ok' ? '확인됨' : status === 'skip' ? '해당 없음' : '확인 필요'}>
      {status === 'ok' ? <CircleCheck size={17} /> : status === 'skip' ? <CircleMinus size={17} />
        : status === 'danger' ? <CircleX size={17} /> : status === 'neutral' ? <CircleDashed size={17} /> : <CircleAlert size={17} />}
    </span>
  </li>;
}

const advisorReasons: Record<string, string> = {
  INPUT_NOT_COMPLETE: '외부 정산 자료 수신이 아직 완료되지 않았습니다.',
  AMOUNT_MISMATCH: '같은 거래 ID의 내부 금액과 외부 정산 금액이 다릅니다.',
  MISSING_SETTLEMENT: '내부 거래에 대응하는 외부 정산 기록이 없습니다.',
  UNEXPECTED_SETTLEMENT: '내부 원장에 없는 거래가 외부 정산 자료에 있습니다.',
  DUPLICATE_SETTLEMENT: '같은 거래 ID의 외부 정산 기록이 둘 이상입니다.',
  UNSETTLED_TRANSACTION: '거래의 정산 상태가 확정되지 않았습니다.',
  EMPTY_BATCH: '비교할 내부 거래가 없습니다.',
  CUTOFF_PASSED: '재처리 마감 시각이 지났습니다.',
  COMPLETE_MATCHING_INPUT: '자료 수신이 완료됐고 거래별 대조 결과가 일치합니다.',
  TRANSACTION_MISMATCH: '거래별 대조에서 추가 확인이 필요한 항목이 있습니다.',
};

const advisorChecks: Record<string, string> = {
  CONFIRM_RECEIPT: '정산 자료 제공처에 남은 기록의 도착 여부를 확인합니다.',
  RECHECK_AT_NEXT_ARRIVAL: '다음 자료가 도착하면 새 입력 버전에서 다시 대조합니다.',
  COMPARE_SOURCE_RECORDS: '두 원천 기록의 증빙을 대조해 어떤 기록의 확인이나 정정이 필요한지 판단합니다.',
  CONTACT_SETTLEMENT_OWNER: '정산 담당자에게 해당 배치와 관측 근거를 전달해 확인을 요청합니다.',
  CHECK_CUTOFF: '업무 마감 시각과 배치 처리 정책을 확인합니다.',
  CONFIRM_BATCH_VERSION: '승인 대상 배치와 입력 버전을 확인합니다.',
  CONFIRM_REPROCESS_NEEDED: '기존 배치 처리 상태를 확인하고 재처리가 필요한지 판단합니다.',
};

function showEvidence(id: string) {
  const target = document.getElementById(id);
  target?.scrollIntoView({ block: 'center', inline: 'nearest' });
  target?.focus({ preventScroll: true });
}

function ModelReview({ advice }: { advice: ModelExplanation }) {
  const disagreement = advice.status === 'DISAGREEMENT';
  const verified = advice.status === 'VERIFIED' || advice.status === 'DISAGREEMENT';
  return <section className="wb-side-block wb-advisor" aria-label="로컬 모델 제안 근거">
    <div className="wb-advisor-head">
      <h3 className="wb-side-title">로컬 모델 제안 근거</h3>
      <span className={`wb-tag ${advice.status === 'VERIFIED' ? 'ok' : 'neutral'}`}>
        {advice.status === 'VERIFIED' ? '근거 검증됨'
          : disagreement ? '담당자 확인' : advice.status === 'FALLBACK' ? '규칙 근거 사용' : '이전 형식'}
      </span>
    </div>
    {advice.action && <p>모델 제안 <code>{advice.action}</code></p>}
    {advice.binding && <p className="wb-muted"><code>{advice.binding.batch_id}</code> · 입력 v{advice.binding.input_version} · {kst(advice.binding.as_of)}</p>}
    {disagreement && <p className="wb-advisor-warning">업무 규칙은 <code>{advice.rule_action}</code>입니다. 제안이 달라 담당자 검토가 필요합니다.</p>}
    {advice.status === 'LEGACY_ACTION_ONLY' && <p className="wb-muted">이 실행에는 조치 값만 저장돼 있습니다.</p>}
    {advice.status === 'FALLBACK' && <p className="wb-muted">
      모델의 설명 근거를 사용할 수 없습니다. {advice.rule_reason && advisorReasons[advice.rule_reason]} <code>{advice.error}</code>
    </p>}
    {verified && <>
      <ul className="wb-advisor-list">{advice.reason_codes?.map(reason => <li key={reason}>{advisorReasons[reason]}</li>)}</ul>
      {advice.summary && <p>거래 {advice.summary.matched_count}/{advice.summary.internal_count}건 일치 · 외부 {advice.summary.external_count}행 · {advice.summary.ingestion_complete ? '자료 수신 완료' : '자료 수신 중'}</p>}
      <ul className="wb-advisor-evidence">
        {advice.evidence?.map(item => <li key={item.evidence_ref}>
          {item.kind === 'batch' ? <>
            <button type="button" className="wb-evidence-link" onClick={() => showEvidence('reconciliation-summary')}>배치 요약 보기</button>
            {advice.reason_codes?.includes('CUTOFF_PASSED') && advice.summary?.cutoff_at && <p>마감 {kst(advice.summary.cutoff_at)}</p>}
          </> : <>
            <button type="button" className="wb-evidence-link" onClick={() => showEvidence(`trade-row-${item.transaction_id}`)}>{item.transaction_id} 거래 보기</button>
            <p>내부 {item.internal ? `${won.format(item.internal.amount_krw)}원 · ${item.internal.status}` : '기록 없음'}</p>
            <p>외부 {item.external.length ? item.external.map(row => `${won.format(row.amount_krw)}원 · ${row.status}`).join(' / ') : '기록 없음'}</p>
            {item.external_count > item.external.length && <p className="wb-muted">외부 {item.external_count}행 중 근거 {item.external.length}행 표시</p>}
            {item.internal && item.external_count === 1 && item.external.length === 1 && <p>차이 {signed(item.external[0].amount_krw - item.internal.amount_krw)}원 (외부 − 내부)</p>}
            <details><summary>원천 행 참조</summary>
              {item.internal && <p><code>{item.internal.ref}</code></p>}
              {item.external.map(row => <p key={row.ref}><code>{row.ref}</code></p>)}
            </details>
          </>}
        </li>)}
      </ul>
      <h4>담당자가 확인할 사항</h4>
      <ul className="wb-advisor-list">{advice.next_checks?.map(check => <li key={check}>{advisorChecks[check]}</li>)}</ul>
    </>}
  </section>;
}

function Sources({ trial }: { trial: LiveTrial }) {
  const groups = sessions(trial.audit);
  const action = proposedAction(trial);
  const approvals = trial.approvals.filter(a => a.input_version === trial.input_version);
  const reserved = trial.audit.some(c => c.status === 'RESERVED') && trial.stage === 'INTERRUPTED';
  return <section className="wb-side-block">
    <h3 className="wb-side-title">근거 출처 (5)</h3>
    <ul className="wb-sources">
      <SourceRow icon={<Landmark size={16} />} name="내부 거래 원장" meta={`SQLite · ${trial.summary.internal_count}행 · ${won.format(trial.internal_total_krw)}원`} status="ok" />
      <SourceRow icon={<Receipt size={16} />} name="외부 정산 자료" status={trial.summary.ingestion_complete ? 'ok' : 'warn'}
        meta={`SQLite · ${trial.summary.external_count}행 · ${trial.summary.ingestion_complete ? '수신 완료' : '일부 미도착'}`} />
      <SourceRow icon={<UserCheck size={16} />} name="운영자 승인 기록"
        status={action !== 'REPROCESS' ? 'skip' : approvals.length ? 'ok' : 'neutral'}
        meta={action !== 'REPROCESS' ? '이 판정에는 승인이 필요 없음' : approvals.length ? `${approvals.length}건 · ${approvals.at(-1)!.status}` : '승인 대기'} />
      <SourceRow icon={<ListChecks size={16} />} name="도구 호출 원장" status={reserved ? 'warn' : 'ok'}
        meta={`${trial.audit.length}회 · 세션 ${groups.length}개${reserved ? ' · 응답 기록 없음 1건' : ''}`} />
      <SourceRow icon={<Scale size={16} />} name="독립 SQL 검증"
        status={!trial.evaluation ? 'neutral' : trial.evaluation.passed ? 'ok' : 'danger'}
        meta={!trial.evaluation ? '결과 없음' : trial.evaluation.passed ? `${Object.keys(trial.evaluation.checks).length}개 검사 통과` : '검사 실패'} />
    </ul>
  </section>;
}

function Results({ trial }: { trial: LiveTrial }) {
  const d = trial.decision;
  const op = trial.operations.at(-1);
  const rows: [string, string | null | undefined][] = [
    ['최종 결정', d?.decision_id], ['업무 작업', op?.operation_id],
    ['결과 참조', d?.result_ref || op?.result_ref], ['로컬 이관 초안', d?.draft_id],
  ];
  return <section className="wb-side-block">
    <h3 className="wb-side-title">결과</h3>
    <ul className="wb-results">
      {rows.map(([k, v]) => <li key={k}>
        <span>{k}</span>{v ? <Ref value={v} label={k} /> : <span className="wb-empty-cell">—</span>}
      </li>)}
    </ul>
  </section>;
}

/* ───────────────────────── Report sections ───────────────────────── */

function Kpis({ trial }: { trial: LiveTrial }) {
  const { ids, flagged } = issues(trial);
  const diff = trial.external_total_krw - trial.internal_total_krw;
  const hidden = diff === 0 && flagged.length > 0;
  return <section id="reconciliation-summary" tabIndex={-1} className="wb-kpis" aria-label="대사 요약 지표">
    <div className="wb-kpi ok">
      <span className="wb-kpi-icon"><CircleCheck size={19} /></span>
      <div><span className="wb-kpi-label">일치 거래</span>
        <strong className="wb-kpi-value">{trial.summary.matched_count}<small>/{ids.length}건</small></strong>
        <span className="wb-kpi-sub">{pct(trial.summary.matched_count, ids.length)} 일치</span></div>
    </div>
    <div className={`wb-kpi ${flagged.length ? 'warn' : 'neutral'}`}>
      <span className="wb-kpi-icon"><TriangleAlert size={19} /></span>
      <div><span className="wb-kpi-label">검토 필요 예외</span>
        <strong className="wb-kpi-value">{flagged.length}<small>건</small></strong>
        <span className="wb-kpi-sub">{flagged.length ? `전체의 ${pct(flagged.length, ids.length)}` : '예외 없음'}</span></div>
    </div>
    <div className="wb-kpi info">
      <span className="wb-kpi-icon"><FileSpreadsheet size={19} /></span>
      <div><span className="wb-kpi-label">내부 거래 총액</span>
        <strong className="wb-kpi-value">₩{won.format(trial.internal_total_krw)}</strong>
        <span className="wb-kpi-sub">외부 ₩{won.format(trial.external_total_krw)}</span></div>
    </div>
    <div className={`wb-kpi ${diff || hidden ? 'warn' : 'neutral'}`}>
      <span className="wb-kpi-icon"><Scale size={19} /></span>
      <div><span className="wb-kpi-label">합계 차이</span>
        <strong className="wb-kpi-value">₩{signed(diff)}</strong>
        <span className="wb-kpi-sub">{diff ? '외부 − 내부' : hidden ? '합계는 같지만 거래 불일치' : '내부 = 외부'}</span></div>
    </div>
  </section>;
}

function MatchTable({ trial }: { trial: LiveTrial }) {
  const { flag, ids } = issues(trial);
  const internalById = new Map(trial.internal.map(row => [row.transaction_id, row]));
  const externalById = new Map<string, LiveTrial['external']>();
  for (const row of trial.external) {
    const group = externalById.get(row.transaction_id);
    if (group) group.push(row);
    else externalById.set(row.transaction_id, [row]);
  }
  return <div className="wb-table-card">
    {!trial.summary.ingestion_complete && <p className="wb-callout info"><CircleDashed size={14} />
      외부 정산 자료가 모두 도착하지 않았습니다. 빈 칸은 미수신 상태입니다.</p>}
    <div className="wb-table-count">총 {won.format(ids.length)}건{ids.length > 8 ? ' · 표 안에서 스크롤' : ''}</div>
    <div className="wb-table-scroll wb-match-scroll" tabIndex={0} aria-label="거래별 대조 표">
      <table className="wb-table">
        <thead><tr><th scope="col">거래 ID</th><th scope="col" className="num">내부 금액</th><th scope="col" className="num">외부 금액</th>
          <th scope="col" className="num">차이</th><th scope="col">상태</th><th scope="col">외부 참조</th></tr></thead>
        <tbody>{ids.map(id => {
          const left = internalById.get(id);
          const right = externalById.get(id) ?? [];
          const rightSum = right.reduce((sum, r) => sum + r.amount_krw, 0);
          const diff = left && right.length ? rightSum - left.amount_krw : null;
          const issue = flag.get(id);
          return <tr key={id} id={`trade-row-${id}`} tabIndex={-1} className={issue ? 'is-flag' : ''}>
            <th scope="row"><code>{id}</code></th>
            <td className="num">{left ? `₩${won.format(left.amount_krw)}` : <span className="wb-empty-cell">—</span>}</td>
            <td className="num">{right.length ? right.map(r => `₩${won.format(r.amount_krw)}`).join(' · ') : <span className="wb-empty-cell">—</span>}</td>
            <td className={`num ${diff ? 'warn-text' : ''}`}>{diff === null ? <span className="wb-empty-cell">—</span> : signed(diff)}</td>
            <td><span className={`wb-status ${issueTone(issue)}`}><span className="wb-status-dot" />{issue ?? '일치'}</span></td>
            <td>{right.length ? <code>{right.map(r => r.external_id).join(' · ')}</code> : <span className="wb-empty-cell">—</span>}</td>
          </tr>;
        })}</tbody>
        <tfoot><tr><th scope="row">합계</th><td className="num">₩{won.format(trial.internal_total_krw)}</td>
          <td className="num">₩{won.format(trial.external_total_krw)}</td>
          <td className={`num ${trial.external_total_krw - trial.internal_total_krw ? 'warn-text' : ''}`}>{signed(trial.external_total_krw - trial.internal_total_krw)}</td>
          <td colSpan={2} className="wb-muted">단위 원(KRW) · 빈 값 —</td></tr></tfoot>
      </table>
    </div>
  </div>;
}

function Exceptions({ trial }: { trial: LiveTrial }) {
  const { flag, flagged } = issues(trial);
  if (!flagged.length) return <p className="wb-none"><CircleCheck size={15} className="ok-text" /> 검토가 필요한 예외가 없습니다.</p>;
  const d = trial.decision;
  return <div className="wb-exceptions">{flagged.map(id => {
    const issue = flag.get(id)!;
    const left = trial.internal.find(r => r.transaction_id === id);
    const right = trial.external.filter(r => r.transaction_id === id);
    const rightSum = right.reduce((sum, r) => sum + r.amount_krw, 0);
    const explain = issue === '금액 불일치' && left
      ? `내부 ₩${won.format(left.amount_krw)} / 외부 ₩${won.format(rightSum)} · 차이 ${signed(rightSum - left.amount_krw)}원. 거래별 금액이 맞지 않습니다.`
      : issue === '미도착' ? '외부 정산 기록이 아직 도착하지 않았습니다. 자료가 모두 도착할 때까지 재처리하지 않습니다.'
      : issue === '중복' ? '같은 거래 ID의 외부 기록이 둘 이상입니다.'
      : issue === '예상 외' ? '내부 거래에 없는 외부 기록입니다.' : '정산이 확정되지 않은 거래입니다.';
    return <article key={id} className={`wb-exception ${issueTone(issue)}`}>
      <div className="wb-exception-head">
        <span className="wb-exception-icon"><FileText size={17} /></span>
        <div><strong>{id} · {issue}</strong><small>{left ? `내부 ₩${won.format(left.amount_krw)}` : '내부 기록 없음'}</small></div>
      </div>
      <p className="wb-exception-text">{explain}</p>
      <div className="wb-exception-link">
        {d?.draft_id ? <><span>로컬 이관 초안에 포함</span><Ref value={d.draft_id} label="이관 초안" /></>
          : d?.outcome === 'WAITING_FOR_INPUT' ? <span className="wb-tag info">자료 대기 결정에 반영</span>
          : <span className="wb-tag neutral">결정 대기</span>}
      </div>
    </article>;
  })}</div>;
}

/* ───────────────────────── Components ───────────────────────── */

function stageTone(stage?: string, outcome?: string): Tone {
  if (outcome) return 'ok';
  if (stage === 'INTERRUPTED') return 'warn';
  if (stage === 'PAUSED_FOR_APPROVAL' || stage === 'APPROVED') return 'info';
  return 'neutral';
}

function StageDot({ stage, outcome }: { stage?: string; outcome?: string }) {
  return <span className={`wb-dot ${stageTone(stage, outcome)}`} aria-hidden="true" />;
}

function StepIcon({ status }: { status: Step['status'] }) {
  if (status === 'done') return <Check size={13} strokeWidth={3} />;
  if (status === 'alert') return <TriangleAlert size={13} />;
  if (status === 'skip') return <Minus size={13} />;
  if (status === 'current') return <span className="wb-step-pulse" />;
  return null;
}

function ActionButton({ action, busy, disabled, onClick }: { action: Action; busy: boolean; disabled: boolean; onClick: () => void }) {
  const kind = action === 'approve' ? 'approve' : action === 'interrupt' ? 'fault' : action === 'resume' ? 'recover' : 'primary';
  const Icon = action === 'approve' ? UserCheck : action === 'interrupt' ? Zap : action === 'resume' ? Undo2 : Play;
  return <button className={`wb-btn ${kind}`} disabled={disabled} onClick={onClick}>
    {busy ? <LoaderCircle size={16} className="wb-spin" /> : <Icon size={16} />}
    {busy ? (action === 'interrupt' ? '프로세스 종료 대기 중…' : '처리 중…') : actionLabel[action]}
  </button>;
}

function Ref({ value, label }: { value: string; label?: string }) {
  const [open, setOpen] = useState(false);
  return <button type="button" className={`wb-ref ${open ? 'open' : ''}`} onClick={() => setOpen(!open)}
    title={value} aria-label={`${label ?? '참조'} ${open ? '접기' : '전체 값 보기'}: ${value}`} aria-expanded={open}>
    <code>{open ? value : short(value)}</code>
  </button>;
}

function LastAction({ last, trial }: { last: ActionResult & { action: Action }; trial: LiveTrial }) {
  let tone: Tone = 'neutral';
  let text = '';
  const approval = trial.approvals.at(-1);
  if (last.status === 'WORKER_INTERRUPTED') {
    tone = 'warn'; text = `작업 프로세스 종료를 관측했습니다 · exit ${last.exit_code}`;
  } else if (last.action === 'approve' && approval) {
    tone = 'info'; text = `승인 요청 처리 → SQLite 승인 레코드 ${short(approval.approval_id, 8, 4)} (${approval.status}) 관측`;
  } else if (last.recovery === 'RETRIEVED_EXISTING_RESULT') {
    tone = 'ok'; text = '새 세션이 기존 작업을 확인하고 이전 결과를 회수했습니다.';
  } else if (last.status === 'UNRESOLVED') {
    tone = 'warn'; text = `${errors[last.reason || ''] || '현재 처리 결과를 확정할 수 없습니다.'} (${last.reason})`;
  } else if (last.status === 'PAUSED_FOR_APPROVAL') {
    tone = 'info'; text = '조사 세션이 REPROCESS를 제안하고 승인 대기에서 멈췄습니다. 업무 쓰기 없음.';
  } else if (last.status === 'FINAL' && trial.decision) {
    tone = 'ok'; text = `최종 결정 기록 · ${outcomeLabel[trial.decision.outcome] ?? trial.decision.outcome}`;
  } else {
    text = `서버 응답 ${last.status}${last.reason ? ` · ${last.reason}` : ''}`;
  }
  return <div className={`wb-last ${tone}`} role="status">
    <span className="wb-eyebrow">직전 조작 · {actionLabel[last.action]}</span>
    <span>{text}</span>
  </div>;
}

function Lens({ title, icon, tone, value, sub, children }: {
  title: string; icon: React.ReactNode; tone: Tone; value: string; sub: string; children?: React.ReactNode;
}) {
  return <section className={`wb-lens ${tone}`} aria-label={title}>
    <header>{icon}<span>{title}</span></header>
    <strong className="wb-lens-value">{value}</strong>
    <p className="wb-lens-sub">{sub}</p>
    {children && <ul className="wb-lens-facts">{children}</ul>}
  </section>;
}

function Fact({ k, children }: { k: string; children: React.ReactNode }) {
  return <li><span>{k}</span><span>{children}</span></li>;
}

function StatusBoard({ trial, last }: { trial: LiveTrial; last: (ActionResult & { action: Action }) | null }) {
  const reserved = trial.audit.filter(c => c.status === 'RESERVED' && c.run_id === trial.run_id).at(-1);
  const approval = trial.approvals.filter(a => a.input_version === trial.input_version).at(-1);
  const stage = trial.stage;

  const run = ({
    NEW: ['실행 전', 'neutral', '조사 세션이 아직 없습니다.'],
    READY: ['조사 준비', 'neutral', '조사 세션을 실행할 수 있습니다.'],
    PAUSED_FOR_APPROVAL: ['승인 대기', 'info', '조사 세션이 제안 후 멈췄습니다. 쓰기 호출은 없습니다.'],
    APPROVED: ['실행 대기', 'info', '승인이 기록됐고 실행 세션은 아직 시작되지 않았습니다.'],
    INTERRUPTED: ['중단', 'warn', last?.exit_code ? `작업 프로세스가 응답 전에 종료됐습니다 (exit ${last.exit_code}).` : '완료 응답이 원장에 남지 않은 호출이 있습니다.'],
    FINAL: ['판정 기록 완료', 'ok', '현재 입력에 대한 최종 결정을 저장했습니다.'],
  } as Record<string, [string, Tone, string]>)[stage] ?? [stage, 'neutral', ''];

  const effectTone: Tone = trial.operations.length ? (stage === 'INTERRUPTED' ? 'info' : 'ok') : 'neutral';
  const effectSub = trial.operations.length
    ? (stage === 'INTERRUPTED' ? '실행은 중단됐지만 DB에는 재처리 작업이 커밋돼 있습니다.' : '재처리 작업이 커밋됐습니다.')
    : stage === 'INTERRUPTED' ? '커밋 전에 중단돼 DB에 남은 작업이 없습니다.'
    : trial.decision?.outcome === 'ESCALATED' ? '재처리 작업 없음 · 로컬 이관 초안만 기록했습니다.'
    : '업무 DB 쓰기 없음';

  const ev = trial.evaluation;
  const checks = ev ? Object.values(ev.checks) : [];
  const evalLens: [string, Tone, string] = !ev
    ? ['결과 없음', 'neutral', trial.decision ? '독립 검증을 아직 읽지 못했습니다.' : '최종 결정이 없어 독립 SQL 검증을 실행하지 않았습니다.']
    : ev.passed ? ['통과', 'ok', `${checks.length}개 검사 모두 통과 · 기대 ${ev.expected_outcome ?? '—'} = 관측 ${ev.observed_outcome ?? '—'}`]
    : ['실패', 'danger', `${checks.filter(x => !x).length}개 검사 실패 · 기대 ${ev.expected_outcome ?? '—'} / 관측 ${ev.observed_outcome ?? '—'}`];

  return <div className="wb-board" aria-label="상태 보드">
    <Lens title="실행 상태 · 하네스" icon={<Activity size={15} />} tone={run[1]} value={run[0]} sub={run[2]}>
      <Fact k="stage"><code>{stage}</code></Fact>
      {reserved && stage === 'INTERRUPTED' && <Fact k="응답 기록 없음"><code>{reserved.tool_name}</code></Fact>}
      <Fact k="호출 예산">{trial.budget.used} / {trial.budget.max_attempts}</Fact>
    </Lens>
    <Lens title="업무 효과 · SQLite" icon={<Database size={15} />} tone={effectTone}
      value={`작업 ${trial.operations.length}건`} sub={effectSub}>
      <Fact k="거래별 결과">{trial.result_count}행</Fact>
      <Fact k="승인">{approval ? `${approval.status === 'CONSUMED' ? '사용됨' : '기록됨'} · v${approval.input_version}` : '기록 없음'}</Fact>
      <Fact k="배치 처리 상태"><code>{trial.processing_state}</code></Fact>
    </Lens>
    <Lens title="최종 결정" icon={<FileText size={15} />} tone={trial.decision ? 'ok' : stage === 'INTERRUPTED' ? 'warn' : 'neutral'}
      value={trial.decision ? (outcomeLabel[trial.decision.outcome] ?? trial.decision.outcome) : trial.decision_count ? '현재 결정 없음' : '결정 0건'}
      sub={trial.decision ? (reasonLabel[trial.decision.reason] ?? trial.decision.reason)
        : stage === 'INTERRUPTED' ? '완료 결정이 기록되기 전에 중단됐습니다.' : '아직 최종 결정이 없습니다.'}>
      {trial.decision && <Fact k="outcome"><code>{trial.decision.outcome}</code></Fact>}
      <Fact k="trial 저장 결정">{trial.decision_count}건</Fact>
    </Lens>
    <Lens title="독립 검증 · SQL" icon={<Scale size={15} />} tone={evalLens[1]} value={evalLens[0]} sub={evalLens[2]} />
  </div>;
}

function InterruptNote({ trial, last }: { trial: LiveTrial; last: (ActionResult & { action: Action }) | null }) {
  const committed = trial.operations.length > 0;
  return <div className="wb-banner warn" role="status">
    <TriangleAlert size={18} />
    <div>
      <strong>실행은 중단됐고, 업무 효과는 {committed ? 'DB에 반영돼 있습니다' : 'DB에 남지 않았습니다'}.</strong>
      <p>
        {committed
          ? '응답은 유실됐지만 커밋된 작업은 남아 있습니다. 다시 실행하지 말고, 새 세션이 저장된 작업부터 확인해야 합니다.'
          : '커밋 전에 종료돼 작업 0건입니다. 새 세션이 미반영을 확인한 뒤 같은 실행 의도로 한 번 실행합니다.'}
        {last?.exit_code ? <> 종료 코드 <code>exit {last.exit_code}</code>.</> : <> 새로고침 후에는 저장된 작업·결정 건수와 원장 상태로 표시합니다.</>}
      </p>
    </div>
  </div>;
}

function RecoverySummary({ trial }: { trial: LiveTrial }) {
  const groups = sessions(trial.audit);
  const recovery = groups.filter(g => g.role === 'recovery').at(-1);
  const broken = groups.find(g => g.role === 'interrupted');
  if (!recovery || !broken || trial.decision?.outcome !== 'REPROCESSED') return null;
  const reexecuted = recovery.calls.some(c => c.tool_name === 'execute_reprocess' && c.status === 'success');
  const sameRef = !reexecuted && trial.decision?.result_ref && trial.operations.length === 1
    && trial.decision.result_ref === trial.operations[0].result_ref;
  return <div className="wb-recovery" aria-label="복구 요약">
    <div className="wb-recovery-side">
      <span className="wb-eyebrow">세션 {broken.index} · {roleLabel[broken.role]}</span>
      <strong className="warn-text">쓰기 시도 {broken.writes}회</strong>
      <p><code>execute_reprocess</code> 응답 기록 없음 (RESERVED)</p>
    </div>
    <ArrowRight className="wb-recovery-arrow" size={20} />
    <div className="wb-recovery-side">
      <span className="wb-eyebrow">세션 {recovery.index} · {roleLabel[recovery.role]}</span>
      <strong className={reexecuted ? 'info-text' : 'ok-text'}>
        {reexecuted ? `확인 후 실행 · 쓰기 ${recovery.writes}회` : `읽기 ${recovery.reads}회 · 쓰기 0회`}
      </strong>
      <p>{recovery.calls.map(c => c.tool_name).join(' → ')}</p>
    </div>
    <div className="wb-recovery-result">
      <span className="wb-eyebrow">결과</span>
      <strong>최종 작업 {trial.operations.length}건</strong>
      <p>{reexecuted ? '미반영을 확인했기 때문에 같은 의도로 한 번 실행했습니다.'
        : sameRef ? '중단 전에 커밋된 작업과 같은 결과 참조를 회수했습니다.' : '저장된 작업을 확인했습니다.'}</p>
      {sameRef && <span className="wb-tag ok"><Check size={11} strokeWidth={3} /> 결과 참조 동일</span>}
    </div>
  </div>;
}

function VersionNote({ trial }: { trial: LiveTrial }) {
  if (trial.id !== 'delayed_arrival' && trial.input_version === 1) return null;
  if (trial.input_version === 1) {
    if (trial.decision?.outcome !== 'WAITING_FOR_INPUT') return null;
    return <div className="wb-version">
      <GitBranch size={16} />
      <div><strong>v1 결정: 자료 도착 대기</strong>
        <p>이 판정은 v1 입력에 대한 정상 결론입니다. 지연 자료가 도착하면 v2로 새 실행(<code>web-v2</code>)을 시작하고 v1 결정은 보존합니다.</p></div>
    </div>;
  }
  const prior = trial.input_version - 1;
  const priorRun = `web-v${prior}`;
  const priorDecisions = trial.decision_count - (trial.decision ? 1 : 0);
  const priorApprovals = trial.approvals.filter(a => a.input_version === prior).length;
  const priorOps = trial.operations.filter(o => o.input_version === prior).length;
  const priorCalls = trial.audit.filter(c => c.run_id === priorRun);
  const priorWrites = priorCalls.filter(c => WRITE_TOOLS.has(c.tool_name)).length;
  return <div className="wb-version">
    <GitBranch size={16} />
    <div>
      <strong>현재 화면은 입력 v{trial.input_version}입니다. v{prior} 기록은 보존됩니다.</strong>
      <ul className="wb-version-facts">
        <li><span>v{prior} 저장 결정</span><b>{priorDecisions}건</b></li>
        <li><span>v{prior} 승인</span><b>{priorApprovals}회</b></li>
        <li><span>v{prior} 업무 작업</span><b>{priorOps}건</b></li>
        <li><span>v{prior} 호출 · 쓰기</span><b>{priorCalls.length}회 · {priorWrites}회</b></li>
      </ul>
      <p className="wb-muted">v{prior} 결정 상세를 함께 보려면 별도 이력 조회 계약이 필요합니다. 여기에는 저장된 건수와 실제 호출만 표시합니다.</p>
    </div>
  </div>;
}

function DecisionPanel({ trial }: { trial: LiveTrial }) {
  const d = trial.decision;
  const ev = trial.evaluation;
  return <div className="wb-decision">
    <div className="wb-decision-head">
      {d ? <>
        <span className={`wb-tag ${d.outcome === 'REPROCESSED' ? 'ok' : 'info'}`}>{outcomeAction[d.outcome] ?? d.outcome}</span>
        <h3>{outcomeLabel[d.outcome] ?? d.outcome}</h3>
        <p>{outcomeMeaning[d.outcome] ?? ''}</p>
        <p className="wb-muted">{reasonLabel[d.reason] ?? d.reason} <code>{d.reason}</code></p>
      </> : <>
        <h3 className="wb-muted-title">최종 결정 없음</h3>
        <p>{stageLabel[trial.stage] ?? trial.stage} 단계입니다. 결정이 기록되면 독립 SQL 검증 결과가 이곳에 표시됩니다.</p>
      </>}
      {trial.model_advice && <p className="wb-model">로컬 모델 제안 <code>{trial.model_advice}</code> · {trial.model_explanation?.status === 'FALLBACK' ? '설명 근거 미검증' : '코드 판정과 별도 기록'}</p>}
    </div>
    <div className="wb-checks">
      <div className="wb-checks-head">
        <span>독립 검증</span>
        <span className={`wb-tag ${!ev ? 'neutral' : ev.passed ? 'ok' : 'danger'}`}>{!ev ? '미실행' : ev.passed ? '통과' : '실패'}</span>
      </div>
      {ev ? <ul>{Object.entries(ev.checks).map(([name, ok]) => <li key={name}>
        {ok ? <CircleCheck size={15} className="ok-text" /> : <CircleAlert size={15} className="danger-text" />}
        <span>{checkLabels[name] || name}</span><code>{name}</code>
      </li>)}</ul> : <p className="wb-muted"><CircleMinus size={14} /> 검증 결과 없음 (<code>evaluation = null</code>)</p>}
    </div>
  </div>;
}

function Ledger({ trial }: { trial: LiveTrial }) {
  const groups = sessions(trial.audit);
  const max = Math.max(trial.budget.max_attempts, trial.budget.used, 1);
  return <div className="wb-ledger">
    <div className="wb-budget">
      <div className="wb-budget-text">
        <span>호출 예산</span><strong>{trial.budget.used} / {trial.budget.max_attempts}</strong>
        <small>trial 단위로 누적 · 세션이 바뀌어도 초기화되지 않습니다</small>
      </div>
      <div className="wb-budget-bar" role="img" aria-label={`누적 시도 ${trial.budget.used}회, 한도 ${trial.budget.max_attempts}회`}>
        {groups.map(g => <span key={g.id} className={`seg ${g.role}`} style={{ width: `${(g.calls.length / max) * 100}%` }}
          title={`세션 ${g.index} · ${roleLabel[g.role]} · ${g.calls.length}회`}>{g.calls.length}</span>)}
      </div>
    </div>
    {!groups.length && <p className="wb-muted wb-pad">이 실험에는 저장된 호출이 없습니다.</p>}
    <div className="wb-sessions">
      {groups.map(g => <article key={g.id} className={`wb-session ${g.role}`}>
        <header>
          <span className="wb-session-no">{g.index}</span>
          <div>
            <strong>{roleLabel[g.role]}</strong>
            <small><code>{g.run_id}</code> · <code title={g.id}>{short(g.id, 12, 4)}</code></small>
          </div>
          <span className="wb-session-counts">읽기 {g.reads} · 쓰기 {g.writes}{g.reserved ? ` · 응답 없음 ${g.reserved}` : ''}</span>
        </header>
        <div className="wb-table-scroll" tabIndex={0} aria-label={`세션 ${g.index} 호출 표`}>
          <table className="wb-table compact">
            <thead><tr><th scope="col">도구</th><th scope="col">구분</th><th scope="col">상태</th><th scope="col" className="num">소요</th></tr></thead>
            <tbody>{g.calls.map(call => {
              const write = WRITE_TOOLS.has(call.tool_name);
              const reserved = call.status === 'RESERVED';
              return <tr key={call.call_id} className={reserved ? 'is-flag' : ''}>
                <th scope="row"><code>{call.tool_name}</code></th>
                <td><span className={`wb-kind ${write ? 'write' : 'read'}`}>{write ? '쓰기' : '읽기'}</span></td>
                <td><span className={`wb-status ${call.status === 'success' ? 'ok' : reserved ? 'warn' : 'danger'}`}><span className="wb-status-dot" />
                  {reserved ? '응답 기록 없음' : call.status === 'success' ? '성공' : call.status}</span>
                  {call.code && <code className="wb-err">{call.code}</code>}</td>
                <td className="num">{call.elapsed_ms === null ? <span className="wb-empty-cell">—</span> : `${call.elapsed_ms} ms`}</td>
              </tr>;
            })}</tbody>
          </table>
        </div>
      </article>)}
    </div>
  </div>;
}

function ScenarioScript({ id }: { id: string }) {
  const scripts: Record<string, string[]> = {
    after_commit: ['사례 조사', '운영자 승인', '커밋 직후 종료', '새 세션에서 회수'],
    before_commit: ['사례 조사', '운영자 승인', '커밋 직전 종료', '확인 후 같은 의도로 실행'],
    delayed_arrival: ['v1 조사', '자료 대기 결정', '지연 자료 도착', 'v2 재조사'],
    amount_swap: ['사례 조사', '거래별 불일치 발견', '로컬 이관 초안'],
    clean: ['사례 조사', '운영자 승인', '재처리 실행', '독립 검증'],
  };
  const list = scripts[id];
  if (!list) return null;
  return <ol className="wb-script">{list.map((item, i) => <li key={item}><span>{i + 1}</span>{item}</li>)}</ol>;
}
