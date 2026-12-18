import Resolver from '@forge/resolver';
import api, { route } from '@forge/api';

const HIGH_RISK_KEYWORDS = [
  'auth', 'token', 'oauth', 'payment', 'billing', 'checkout',
  'schema', 'migration', 'database', 'db', 'sql',
  'deploy', 'release', 'rollout', 'permission', 'security', 'webhook'
];

const RUNBOOK_DOC_TERMS = [
  'runbook', 'playbook', 'rfc', 'adr', 'architecture', 'migration',
  'rollout', 'rollback', 'incident', 'sop', 'design', 'spec'
];

const GATE_LABELS = ['contextradar-go', 'contextradar-caution', 'contextradar-nogo'];
const RELEASE_RISK_LABEL = 'release-risk';
const GATE_MARKER_PREFIX = 'ContextRadar Decision Gate:';
const CONCURRENCY_LIMIT = 5;
const MAX_BLOCKER_DEPTH = 3;
const MAX_GRAPH_NODES = 25;

function normalizeIssueKey(issueKey) {
  const normalized = String(issueKey || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]+-\d+$/.test(normalized)) {
    throw new Error(`Invalid Jira issue key: "${issueKey}"`);
  }
  return normalized;
}

function normalizeProjectKey(projectKey) {
  const normalized = String(projectKey || '').trim().toUpperCase();
  if (!/^[A-Z][A-Z0-9_]*$/.test(normalized)) {
    throw new Error(`Invalid or missing Jira project key: "${projectKey}"`);
  }
  return normalized;
}

function extractTextFromAdf(node) {
  if (!node) return '';
  if (typeof node === 'string') return node;
  if (node.text) return node.text;
  if (Array.isArray(node.content)) return node.content.map(extractTextFromAdf).join(' ');
  return '';
}

async function mapWithConcurrency(items, limit, worker) {
  const results = new Array(items.length);
  let index = 0;

  async function runWorker() {
    while (index < items.length) {
      const currentIndex = index++;
      results[currentIndex] = await worker(items[currentIndex], currentIndex);
    }
  }

  const workers = Array.from({ length: Math.min(limit, items.length) }, () => runWorker());
  await Promise.all(workers);
  return results;
}

function isBlockedByRelation(relLower, isInward) {
  return (
    (isInward && relLower.includes('block')) ||
    relLower.includes('blocked by') ||
    relLower.includes('depends on')
  );
}

function isBlocksRelation(relLower, isInward) {
  return !isInward && relLower.includes('block');
}

function extractDirectBlockers(issuelinks = []) {
  const blockers = [];
  for (const link of issuelinks) {
    const isInward = Boolean(link.inwardIssue);
    const linked = link.inwardIssue || link.outwardIssue;
    if (!linked?.key) continue;

    const rel = isInward ? link.type?.inward : link.type?.outward;
    const relLower = (rel || '').toLowerCase();
    const statusCat = linked?.fields?.status?.statusCategory?.key;
    const statusName = linked?.fields?.status?.name || 'Open';

    if (statusCat === 'done') continue;

    if (isBlockedByRelation(relLower, isInward)) {
      blockers.push({
        key: linked.key,
        rel: rel || 'blocked by',
        status: statusName,
        statusCategory: statusCat
      });
    }
  }
  return blockers;
}

function extractDownstreamBlocks(issuelinks = []) {
  const downstream = [];
  for (const link of issuelinks) {
    const isInward = Boolean(link.inwardIssue);
    const linked = link.inwardIssue || link.outwardIssue;
    if (!linked?.key) continue;

    const rel = isInward ? link.type?.inward : link.type?.outward;
    const relLower = (rel || '').toLowerCase();
    const statusCat = linked?.fields?.status?.statusCategory?.key;
    const statusName = linked?.fields?.status?.name || 'Open';

    if (statusCat === 'done') continue;

    if (isBlocksRelation(relLower, isInward)) {
      downstream.push({
        key: linked.key,
        rel: rel || 'blocks',
        status: statusName
      });
    }
  }
  return downstream;
}

async function fetchIssueForGraph(issueKey) {
  const normalized = normalizeIssueKey(issueKey);
  const res = await api.asUser().requestJira(
    route`/rest/api/3/issue/${normalized}?fields=summary,status,issuelinks`
  );
  if (!res.ok) {
    return null;
  }
  const data = await res.json();
  return {
    key: data.key,
    summary: data.fields?.summary || data.key,
    status: data.fields?.status?.name || 'Unknown',
    statusCategory: data.fields?.status?.statusCategory?.key,
    issuelinks: data.fields?.issuelinks || []
  };
}

async function analyzeBlockerGraph(rootIssueKey, rootIssuelinks, sharedCache = null) {
  const directBlockers = extractDirectBlockers(rootIssuelinks);
  const allBlockerKeys = new Set();
  const chains = [];
  const cycles = [];
  const visitedGlobal = new Set([rootIssueKey]);
  const cache = sharedCache || new Map();

  async function getIssue(key) {
    if (cache.has(key)) return cache.get(key);
    if (cache.size >= MAX_GRAPH_NODES) return null;
    const issue = await fetchIssueForGraph(key);
    cache.set(key, issue);
    return issue;
  }

  async function walk(currentKey, path, depth) {
    if (depth > MAX_BLOCKER_DEPTH) return;

    const issue =
      currentKey === rootIssueKey
        ? { key: rootIssueKey, issuelinks: rootIssuelinks }
        : await getIssue(currentKey);

    if (!issue) return;

    const blockers = extractDirectBlockers(issue.issuelinks || []);

    if (blockers.length === 0) {
      if (path.length > 1) {
        chains.push([...path]);
      }
      return;
    }

    for (const b of blockers) {
      allBlockerKeys.add(b.key);

      if (path.includes(b.key)) {
        const cycleStart = path.indexOf(b.key);
        const cycle = [...path.slice(cycleStart), b.key];
        cycles.push(cycle);
        continue;
      }

      if (visitedGlobal.has(b.key) && depth > 0) {
        chains.push([...path, b.key]);
        continue;
      }

      visitedGlobal.add(b.key);
      await walk(b.key, [...path, b.key], depth + 1);
    }
  }

  await walk(rootIssueKey, [rootIssueKey], 0);

  const uniqueCycles = [];
  const cycleSeen = new Set();
  for (const c of cycles) {
    let minIdx = 0;
    for (let i = 1; i < c.length - 1; i++) {
      if (c[i] < c[minIdx]) minIdx = i;
    }
    const rotated = [...c.slice(minIdx, -1), ...c.slice(0, minIdx), c[minIdx]];
    const sig = rotated.join('→');
    if (!cycleSeen.has(sig)) {
      cycleSeen.add(sig);
      uniqueCycles.push(rotated);
    }
  }

  const uniqueChains = [];
  const chainSeen = new Set();
  for (const ch of chains) {
    const sig = ch.join('→');
    if (!chainSeen.has(sig)) {
      chainSeen.add(sig);
      uniqueChains.push(ch);
    }
  }

  return {
    directBlockers,
    allBlockerKeys: [...allBlockerKeys],
    chains: uniqueChains,
    cycles: uniqueCycles,
    hasCycle: uniqueCycles.length > 0
  };
}

function inspectConfluenceLinks(remoteLinks = [], blastTerms = []) {
  const confluenceItems = [];
  for (const rl of remoteLinks || []) {
    const url = String(rl?.object?.url || '');
    const urlLower = url.toLowerCase();
    const appType = String(rl?.application?.type || '').toLowerCase();
    const title = String(rl?.object?.title || '').trim();
    const summary = String(rl?.object?.summary || '').trim();

    const isConfluence = appType.includes('confluence') || urlLower.includes('/wiki/');
    if (!isConfluence) continue;

    const docHaystack = `${title} ${summary} ${urlLower}`.toLowerCase();
    const matchedDocTerms = RUNBOOK_DOC_TERMS.filter((term) => docHaystack.includes(term));
    const matchedRiskOverlap = blastTerms.filter((kw) => docHaystack.includes(kw.toLowerCase()));

    confluenceItems.push({
      title: title || 'Confluence Page',
      url,
      hasRunbookSignal: matchedDocTerms.length > 0 || matchedRiskOverlap.length > 0,
      matchedDocTerms,
      matchedRiskOverlap
    });
  }

  const verifiedRunbooks = confluenceItems.filter((c) => c.hasRunbookSignal);
  return {
    confluenceItems,
    confluenceCount: confluenceItems.length,
    confluenceTitles: confluenceItems.map((c) => c.title),
    verifiedRunbookCount: verifiedRunbooks.length,
    runbookVerified: verifiedRunbooks.length > 0 || confluenceItems.length > 0
  };
}

function buildContextAwareFixes({
  issueKey,
  hasCycle,
  cycles = [],
  directBlockers = [],
  blockerChains = [],
  matchedBlastTerms = [],
  confluenceInfo = {},
  hasDesc = true,
  hasAssignee = true,
  priorityName = 'Medium',
  commentsCount = 0,
  daysSinceUpdate = 0,
  linksCount = 0,
  openDependencies = []
}) {
  const fixes = [];
  const blastSummary = matchedBlastTerms.slice(0, 3).join('/');

  if (hasCycle && cycles.length > 0) {
    fixes.push(`Break blocker cycle ${cycles[0]} before shipping ${issueKey}.`);
  }

  for (const b of directBlockers) {
    fixes.push(`Resolve blocker ${b.key} (${b.status}) before shipping ${issueKey}.`);
  }

  const longestChain = (blockerChains || []).reduce(
    (best, current) => (current.length > best.length ? current : best),
    []
  );
  if (longestChain.length > 2 && !hasCycle) {
    fixes.push(`Clear upstream chain ${longestChain.join(' → ')} before releasing ${issueKey}.`);
  }

  if (matchedBlastTerms.length > 0) {
    if ((confluenceInfo.confluenceCount || 0) === 0) {
      fixes.push(
        `Attach a Confluence runbook covering ${blastSummary} rollout before merge on ${issueKey}.`
      );
    } else if ((confluenceInfo.verifiedRunbookCount || 0) === 0) {
      const docTitle = (confluenceInfo.confluenceTitles || [])[0] || 'linked Confluence doc';
      fixes.push(
        `Verify "${docTitle}" covers ${blastSummary} rollout and rollback steps for ${issueKey}.`
      );
    } else {
      fixes.push(`Confirm rollback guardrails for ${blastSummary} on ${issueKey}.`);
    }
  }

  const isStale = daysSinceUpdate >= 7;
  if (!hasAssignee && isStale) {
    fixes.push(
      `Assign an owner and post a status update on ${issueKey} (stale for ${daysSinceUpdate} days).`
    );
  } else {
    if (!hasAssignee) {
      fixes.push(`Assign a release owner to ${issueKey} before release sign-off.`);
    }
    if (isStale) {
      fixes.push(
        `Post a status update on ${issueKey} before release (no updates for ${daysSinceUpdate} days).`
      );
    }
  }

  if (!hasDesc) {
    fixes.push(`Add acceptance criteria and rollback steps to ${issueKey}.`);
  }

  if ((priorityName === 'High' || priorityName === 'Highest') && commentsCount === 0) {
    fixes.push(
      `Record reviewer sign-off in ${issueKey} comments (${priorityName} priority with 0 comments).`
    );
  }

  for (const dep of openDependencies.slice(0, 2)) {
    fixes.push(`Confirm readiness of ${dep.key} (${dep.rel}) before shipping ${issueKey}.`);
  }

  if (linksCount === 0 && directBlockers.length === 0 && !hasCycle) {
    fixes.push(`Link test or dependency issues to ${issueKey} to verify blast radius.`);
  }

  const uniqueFixes = [...new Set(fixes)];
  const nextFix =
    uniqueFixes[0] || `No blockers or context gaps on ${issueKey} — ready for release check.`;

  return { nextFix, fixes: uniqueFixes };
}

async function scoreIssueFields(issueKey, f, remoteLinks = [], sharedGraphCache = null) {
  let score = 100;
  const findings = [];

  const summaryText = (f.summary || '').toLowerCase();
  const descText = extractTextFromAdf(f.description).toLowerCase();
  const labels = Array.isArray(f.labels) ? f.labels : [];
  const labelsText = labels.join(' ').toLowerCase();
  const hasReleaseRiskTag = labels.includes(RELEASE_RISK_LABEL);
  const combinedText = `${summaryText} ${descText} ${labelsText}`;

  const matchedBlastTerms = HIGH_RISK_KEYWORDS.filter((kw) => {
    const escaped = kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    return new RegExp(`\\b${escaped}\\b`, 'i').test(combinedText);
  });

  const confluenceInfo = inspectConfluenceLinks(remoteLinks, matchedBlastTerms);
  const links = f.issuelinks || [];

  const graph = await analyzeBlockerGraph(issueKey, links, sharedGraphCache);
  const { directBlockers, allBlockerKeys, chains, cycles, hasCycle } = graph;
  const formattedCycles = cycles.map((c) => c.join(' → '));
  const formattedChains = chains.map((c) => c.join(' → '));

  const downstream = extractDownstreamBlocks(links);

  if (hasCycle) {
    score -= 40;
    findings.unshift(`CIRCULAR BLOCKER CYCLE DETECTED: ${formattedCycles.join(' | ')} (-40)`);
  }

  if (directBlockers.length > 0) {
    const directPenalty = directBlockers.length * 25;
    score -= directPenalty;
    const directStr = directBlockers
      .map((b) => `${b.key} (${b.rel}: ${b.status})`)
      .join(', ');
    findings.unshift(`DIRECT BLOCKER(S): ${directStr} (-${directPenalty})`);
  }

  const indirectKeys = allBlockerKeys.filter(
    (k) => !directBlockers.some((d) => d.key === k)
  );
  if (indirectKeys.length > 0) {
    const indirectPenalty = Math.min(20, indirectKeys.length * 10);
    score -= indirectPenalty;
    findings.push(
      `TRANSITIVE BLOCKERS (depth > 1): ${indirectKeys.join(', ')} (-${indirectPenalty})`
    );
    const longest = chains.reduce((a, b) => (a.length >= b.length ? a : b), []);
    if (longest.length > 2) {
      findings.push(`Blocker chain: ${longest.join(' → ')}`);
    }
  }

  for (const d of downstream) {
    findings.push(`Upstream prerequisite: blocks ${d.key} (${d.status})`);
  }

  const openDependencies = [];
  for (const link of links) {
    const isInward = Boolean(link.inwardIssue);
    const linked = link.inwardIssue || link.outwardIssue;
    if (!linked?.key) continue;
    const statusCat = linked?.fields?.status?.statusCategory?.key;
    if (statusCat === 'done') continue;

    const rel = isInward ? link.type?.inward : link.type?.outward;
    const relLower = (rel || '').toLowerCase();

    const isBlocker =
      isBlockedByRelation(relLower, isInward) || isBlocksRelation(relLower, isInward);
    if (!isBlocker) {
      score -= 10;
      const relLabel = rel || 'linked';
      findings.push(`Open dependency ${linked.key} (${relLabel}) (-10)`);
      openDependencies.push({ key: linked.key, rel: relLabel });
    }
  }

  const hasDesc = descText.trim().length > 0;
  if (!hasDesc) {
    score -= 20;
    findings.push('Missing issue description / acceptance specs (-20)');
  } else {
    findings.push('Specification & description present');
  }

  const hasAssignee = Boolean(f.assignee);
  if (!hasAssignee) {
    score -= 15;
    findings.push('No owner assigned to this ticket (-15)');
  } else {
    findings.push(`Owned by ${f.assignee.displayName}`);
  }

  if (links.length === 0 && allBlockerKeys.length === 0) {
    score -= 10;
    findings.push('Zero linked Jira dependencies or test items verified (-10)');
  } else if (allBlockerKeys.length === 0 && links.length > 0) {
    findings.push(`${links.length} linked Jira work item(s) checked`);
  }

  const priorityName = f.priority?.name || 'Medium';
  const commentsCount = f.comment?.total || 0;
  if ((priorityName === 'High' || priorityName === 'Highest') && commentsCount === 0) {
    score -= 15;
    findings.push(`${priorityName} priority change with zero review discussion (-15)`);
  }

  if (matchedBlastTerms.length > 0) {
    score -= 10;
    findings.push(`High blast-radius surface detected: ${matchedBlastTerms.join(', ')} (-10)`);

    if (confluenceInfo.confluenceCount === 0) {
      score -= 10;
      findings.push('High-risk surface has zero linked Confluence runbook/spec (-10)');
    } else if (confluenceInfo.verifiedRunbookCount > 0) {
      findings.push(
        `Confluence runbook verified (${confluenceInfo.verifiedRunbookCount}): ${confluenceInfo.confluenceTitles.slice(0, 2).join(', ')}`
      );
    } else {
      findings.push(
        `Confluence page linked (${confluenceInfo.confluenceCount}): ${confluenceInfo.confluenceTitles.slice(0, 2).join(', ')}`
      );
    }
  } else if (confluenceInfo.confluenceCount > 0) {
    findings.push(
      `Confluence context linked (${confluenceInfo.confluenceCount}): ${confluenceInfo.confluenceTitles.slice(0, 2).join(', ')}`
    );
  }

  if (hasReleaseRiskTag) {
    findings.push(`Flagged with ${RELEASE_RISK_LABEL} label`);
  }

  let daysSinceUpdate = 0;
  if (f.updated) {
    daysSinceUpdate = Math.floor(
      (Date.now() - new Date(f.updated).getTime()) / (1000 * 60 * 60 * 24)
    );
    if (daysSinceUpdate >= 7) {
      score -= 10;
      findings.push(`Stale ticket: no updates for ${daysSinceUpdate} day(s) (-10)`);
    }
  }

  score = Math.max(0, Math.min(100, score));
  const riskLevel = score >= 80 ? 'Low Risk' : score >= 55 ? 'Moderate Risk' : 'High Risk';
  const verdict =
    score >= 80 ? 'GO — Safe to Ship' : score >= 55 ? 'CAUTION — Review Gaps' : 'NO-GO — Resolve Blockers';
  const gateLabel =
    score >= 80 ? 'contextradar-go' : score >= 55 ? 'contextradar-caution' : 'contextradar-nogo';

  const uniqueFindings = [...new Set(findings)];
  const { nextFix, fixes: prioritizedFixes } = buildContextAwareFixes({
    issueKey,
    hasCycle,
    cycles: formattedCycles,
    directBlockers,
    blockerChains: formattedChains,
    matchedBlastTerms,
    confluenceInfo,
    hasDesc,
    hasAssignee,
    priorityName,
    commentsCount,
    daysSinceUpdate,
    linksCount: links.length,
    openDependencies
  });

  const blockers = directBlockers.map(
    (b) => `${b.key} (${b.rel}: ${b.status})`
  );
  if (hasCycle) {
    blockers.unshift(`CYCLE: ${formattedCycles[0]}`);
  }

  return {
    issueKey,
    summary: f.summary || issueKey,
    assigneeName: f.assignee?.displayName || 'Unassigned',
    status: f.status?.name || 'Unknown',
    score,
    riskLevel,
    verdict,
    gateLabel,
    hasReleaseRiskTag,
    labels,
    findings: uniqueFindings,
    nextFix,
    fixes: prioritizedFixes,
    blockers,
    blockersCount: allBlockerKeys.length + (hasCycle ? 1 : 0),
    directBlockersCount: directBlockers.length,
    hasCycle,
    cycles: formattedCycles,
    blockerChains: formattedChains,
    blastRadiusTerms: matchedBlastTerms,
    blastRadiusHigh: matchedBlastTerms.length > 0,
    linksCount: links.length,
    confluenceCount: confluenceInfo.confluenceCount,
    confluenceTitles: confluenceInfo.confluenceTitles,
    verifiedRunbookCount: confluenceInfo.verifiedRunbookCount,
    runbookVerified: confluenceInfo.runbookVerified,
    commentsCount,
    daysSinceUpdate
  };
}

async function fetchRemoteLinksSafe(issueKey) {
  try {
    const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/remotelink`);
    if (!res.ok) return [];
    const data = await res.json();
    return Array.isArray(data) ? data : [];
  } catch {
    return [];
  }
}

async function fetchScoredIssue(issueKey, sharedGraphCache = null) {
  const normalizedKey = normalizeIssueKey(issueKey);
  const [issueRes, remoteLinks] = await Promise.all([
    api.asUser().requestJira(
      route`/rest/api/3/issue/${normalizedKey}?fields=summary,description,priority,assignee,status,issuelinks,comment,labels,updated`
    ),
    fetchRemoteLinksSafe(normalizedKey)
  ]);

  if (!issueRes.ok) {
    const errText = await issueRes.text();
    throw new Error(`Jira API error (${issueRes.status}) for ${normalizedKey}: ${errText}`);
  }
  const issue = await issueRes.json();
  return scoreIssueFields(normalizedKey, issue.fields || {}, remoteLinks, sharedGraphCache);
}

async function runProjectRadar(projectKey) {
  const normalizedProject = normalizeProjectKey(projectKey);
  const jql = `project = "${normalizedProject}" ORDER BY updated DESC`;
  const searchRes = await api.asUser().requestJira(route`/rest/api/3/search/jql`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({
      jql,
      maxResults: 25,
      fields: [
        'summary',
        'description',
        'priority',
        'assignee',
        'status',
        'issuelinks',
        'comment',
        'labels',
        'updated'
      ]
    })
  });

  if (!searchRes.ok) {
    const errText = await searchRes.text();
    throw new Error(`Jira search error (${searchRes.status}) for ${normalizedProject}: ${errText}`);
  }

  const searchData = await searchRes.json();
  const rawIssues = searchData.issues || [];
  const sharedGraphCache = new Map();

  const issues = await mapWithConcurrency(rawIssues, CONCURRENCY_LIMIT, async (item) => {
    const remoteLinks = await fetchRemoteLinksSafe(item.key);
    return scoreIssueFields(item.key, item.fields || {}, remoteLinks, sharedGraphCache);
  });

  issues.sort((a, b) => a.score - b.score);

  const goCount = issues.filter((i) => i.score >= 80).length;
  const cautionCount = issues.filter((i) => i.score >= 55 && i.score < 80).length;
  const noGoCount = issues.filter((i) => i.score < 55).length;
  const avgScore =
    issues.length > 0
      ? Math.round(issues.reduce((sum, i) => sum + i.score, 0) / issues.length)
      : 100;
  const totalBlockers = issues.reduce((sum, i) => sum + (i.blockersCount || 0), 0);
  const confluenceLinkedTotal = issues.filter((i) => (i.confluenceCount || 0) > 0).length;
  const cycleCount = issues.filter((i) => i.hasCycle).length;

  return {
    projectKey: normalizedProject,
    avgScore,
    totalBlockers,
    totalScanned: issues.length,
    confluenceLinkedTotal,
    cycleCount,
    goCount,
    cautionCount,
    noGoCount,
    issues
  };
}

async function applyLabelsToIssue(issueKey, nextLabels) {
  const putRes = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}`, {
    method: 'PUT',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ fields: { labels: nextLabels } })
  });

  if (!putRes.ok) {
    throw new Error(`Failed to update labels on ${issueKey}: ${putRes.status}`);
  }
}

async function applyGateLabelToIssue(issueKey, gateLabel) {
  const normalizedKey = normalizeIssueKey(issueKey);
  const getRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/${normalizedKey}?fields=labels`
  );
  if (!getRes.ok) {
    throw new Error(`Failed to fetch labels for ${normalizedKey}: ${getRes.status}`);
  }
  const issueData = await getRes.json();
  const currentLabels = Array.isArray(issueData.fields?.labels) ? issueData.fields.labels : [];
  const cleaned = currentLabels.filter((l) => !GATE_LABELS.includes(l));
  const nextLabels = [...new Set([...cleaned, gateLabel])];

  const alreadyExact =
    currentLabels.length === nextLabels.length &&
    currentLabels.every((l) => nextLabels.includes(l));

  if (alreadyExact) {
    return {
      ok: true,
      issueKey: normalizedKey,
      appliedLabel: gateLabel,
      labels: nextLabels,
      updated: false
    };
  }

  await applyLabelsToIssue(normalizedKey, nextLabels);
  return {
    ok: true,
    issueKey: normalizedKey,
    appliedLabel: gateLabel,
    labels: nextLabels,
    updated: true
  };
}

async function applyReleaseRiskTagToIssue(issueKey) {
  const normalizedKey = normalizeIssueKey(issueKey);
  const getRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/${normalizedKey}?fields=labels`
  );
  if (!getRes.ok) {
    throw new Error(`Failed to fetch labels for ${normalizedKey}: ${getRes.status}`);
  }
  const issueData = await getRes.json();
  const currentLabels = Array.isArray(issueData.fields?.labels) ? issueData.fields.labels : [];

  if (currentLabels.includes(RELEASE_RISK_LABEL)) {
    const audit = await fetchScoredIssue(normalizedKey);
    return {
      ok: true,
      issueKey: normalizedKey,
      appliedLabel: RELEASE_RISK_LABEL,
      labels: currentLabels,
      updated: false,
      audit
    };
  }

  const nextLabels = [...new Set([...currentLabels, RELEASE_RISK_LABEL])];
  await applyLabelsToIssue(normalizedKey, nextLabels);

  const audit = await fetchScoredIssue(normalizedKey);
  return {
    ok: true,
    issueKey: normalizedKey,
    appliedLabel: RELEASE_RISK_LABEL,
    labels: nextLabels,
    updated: true,
    audit
  };
}

function buildDecisionGateAdf(audit) {
  const { issueKey, score, riskLevel, verdict, gateLabel, findings, fixes, hasCycle, cycles, nextFix } =
    audit;
  const headerText = `${GATE_MARKER_PREFIX} ${verdict} (${score}/100 - ${riskLevel} | ${gateLabel}) [${issueKey}]`;

  const content = [
    {
      type: 'paragraph',
      content: [{ type: 'text', text: headerText, marks: [{ type: 'strong' }] }]
    },
    {
      type: 'bulletList',
      content: (findings || []).map((item) => ({
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: item }] }]
      }))
    }
  ];

  if (hasCycle && cycles?.length) {
    content.push({
      type: 'paragraph',
      content: [
        {
          type: 'text',
          text: `Circular dependency: ${cycles[0]}`,
          marks: [{ type: 'strong' }]
        }
      ]
    });
  }

  if (nextFix) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: `Priority Next Fix: ${nextFix}`, marks: [{ type: 'strong' }] }]
    });
  }

  if (Array.isArray(fixes) && fixes.length > 0) {
    content.push({
      type: 'paragraph',
      content: [{ type: 'text', text: 'Required Next Steps:', marks: [{ type: 'strong' }] }]
    });
    content.push({
      type: 'bulletList',
      content: fixes.map((fix) => ({
        type: 'listItem',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: `Fix: ${fix}` }] }]
      }))
    });
  }

  return { headerText, body: { type: 'doc', version: 1, content } };
}

async function postDecisionGateComment(issueKey, audit) {
  const { headerText, body } = buildDecisionGateAdf(audit);

  const listRes = await api.asUser().requestJira(
    route`/rest/api/3/issue/${issueKey}/comment?maxResults=50&orderBy=-created`
  );
  if (listRes.ok) {
    const listData = await listRes.json();
    const comments = listData.comments || [];
    const existing = comments.find((c) => extractTextFromAdf(c.body).includes(GATE_MARKER_PREFIX));
    if (existing) {
      const existingText = extractTextFromAdf(existing.body);
      if (existingText.includes(headerText)) {
        return { ok: true, commentId: existing.id, action: 'unchanged' };
      }
      const updRes = await api.asUser().requestJira(
        route`/rest/api/3/issue/${issueKey}/comment/${existing.id}`,
        {
          method: 'PUT',
          headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
          body: JSON.stringify({ body })
        }
      );
      if (!updRes.ok) {
        throw new Error(`Failed to update Decision Gate comment: ${updRes.status}`);
      }
      return { ok: true, commentId: existing.id, action: 'updated' };
    }
  }

  const res = await api.asUser().requestJira(route`/rest/api/3/issue/${issueKey}/comment`, {
    method: 'POST',
    headers: { Accept: 'application/json', 'Content-Type': 'application/json' },
    body: JSON.stringify({ body })
  });

  if (!res.ok) {
    throw new Error(`Failed to post comment: ${res.status}`);
  }
  const created = await res.json();
  return { ok: true, commentId: created.id, action: 'created' };
}

function unwrapInvocation(eventOrPayload, maybeContext) {
  const payload = eventOrPayload?.payload ?? eventOrPayload ?? {};
  const context = eventOrPayload?.context ?? maybeContext ?? {};
  return { payload, context };
}

const resolver = new Resolver();

resolver.define('getContextRadar', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) throw new Error('No issue key found in context');
  return fetchScoredIssue(issueKey);
});

resolver.define('postDecisionGate', async ({ context }) => {
  const issueKey = context?.extension?.issue?.key;
  if (!issueKey) throw new Error('No issue key found in context');
  const audit = await fetchScoredIssue(issueKey);
  await applyGateLabelToIssue(issueKey, audit.gateLabel);
  return postDecisionGateComment(issueKey, audit);
});

resolver.define('applyGateLabel', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('No issue key found in context or payload');
  const audit = await fetchScoredIssue(issueKey);
  return applyGateLabelToIssue(issueKey, audit.gateLabel);
});

resolver.define('tagReleaseRisk', async ({ payload, context }) => {
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) throw new Error('No issue key found in context or payload');
  return applyReleaseRiskTagToIssue(issueKey);
});

export const handler = resolver.getDefinitions();

const projectResolver = new Resolver();

projectResolver.define('getProjectRadar', async ({ context }) => {
  const projectKey =
    context?.extension?.project?.key || context?.extension?.issue?.key?.split('-')[0];
  return runProjectRadar(projectKey);
});

projectResolver.define('applyProjectGateLabels', async ({ context }) => {
  const projectKey =
    context?.extension?.project?.key || context?.extension?.issue?.key?.split('-')[0];
  const radar = await runProjectRadar(projectKey);
  const results = await mapWithConcurrency(radar.issues, CONCURRENCY_LIMIT, (item) =>
    applyGateLabelToIssue(item.issueKey, item.gateLabel)
  );
  return {
    ok: true,
    updatedCount: results.filter((r) => r.updated).length,
    totalEvaluated: results.length,
    results
  };
});

export const projectHandler = projectResolver.getDefinitions();

export async function rovoScoreIssue(eventOrPayload, maybeContext) {
  const { payload, context } = unwrapInvocation(eventOrPayload, maybeContext);
  const issueKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!issueKey) {
    return { error: 'Please provide a Jira issueKey (for example, KAN-1).' };
  }
  return fetchScoredIssue(issueKey);
}

export async function rovoScanProject(eventOrPayload, maybeContext) {
  const { payload, context } = unwrapInvocation(eventOrPayload, maybeContext);
  const projectKey =
    payload?.projectKey ||
    context?.extension?.project?.key ||
    context?.extension?.issue?.key?.split('-')[0];
  if (!projectKey) {
    return { error: 'Please provide a Jira projectKey (for example, KAN).' };
  }
  return runProjectRadar(projectKey);
}

export async function rovoRemediateIssue(eventOrPayload, maybeContext) {
  const { payload, context } = unwrapInvocation(eventOrPayload, maybeContext);
  const rawKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!rawKey) {
    return { error: 'Please provide a Jira issueKey (for example, KAN-1).' };
  }
  const audit = await fetchScoredIssue(rawKey);
  const labelResult = await applyGateLabelToIssue(audit.issueKey, audit.gateLabel);
  const commentResult = await postDecisionGateComment(audit.issueKey, audit);
  return {
    ok: true,
    issueKey: audit.issueKey,
    score: audit.score,
    riskLevel: audit.riskLevel,
    verdict: audit.verdict,
    hasCycle: audit.hasCycle,
    cycles: audit.cycles,
    appliedLabel: labelResult.appliedLabel,
    labelUpdated: labelResult.updated,
    commentPosted: commentResult.action === 'created' || commentResult.action === 'updated',
    commentAction: commentResult.action,
    nextFix: audit.nextFix,
    fixes: audit.fixes
  };
}

export async function rovoTagReleaseRisk(eventOrPayload, maybeContext) {
  const { payload, context } = unwrapInvocation(eventOrPayload, maybeContext);
  const rawKey = payload?.issueKey || context?.extension?.issue?.key;
  if (!rawKey) {
    return { error: 'Please provide a Jira issueKey (for example, KAN-4).' };
  }
  const result = await applyReleaseRiskTagToIssue(rawKey);
  return {
    ok: true,
    issueKey: result.issueKey,
    appliedLabel: result.appliedLabel,
    labelUpdated: result.updated,
    labels: result.labels,
    score: result.audit.score,
    riskLevel: result.audit.riskLevel,
    verdict: result.audit.verdict,
    hasCycle: result.audit.hasCycle,
    cycles: result.audit.cycles,
    nextFix: result.audit.nextFix,
    fixes: result.audit.fixes
  };
}