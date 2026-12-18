import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Text,
  Strong,
  Stack,
  Inline,
  Button,
  Lozenge,
  SectionMessage,
  ProgressBar,
  DynamicTable,
  Spinner
} from '@forge/react';
import { invoke } from '@forge/bridge';

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [tagging, setTagging] = useState(false);
  const [taggingKey, setTaggingKey] = useState(null);
  const [statusMsg, setStatusMsg] = useState('');
  const [error, setError] = useState(null);
  const [filter, setFilter] = useState('ALL');

  const loadProject = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke('getProjectRadar');
      setData(res);
    } catch (err) {
      setError(err.message || 'Failed to scan project');
    } finally {
      setLoading(false);
    }
  };

  const handleTagAll = async () => {
    setTagging(true);
    setStatusMsg('');
    try {
      const res = await invoke('applyProjectGateLabels');
      setStatusMsg(
        `Synced gate labels: ${res.updatedCount} updated across ${res.totalEvaluated} evaluated issue(s).`
      );
      await loadProject();
    } catch (err) {
      setStatusMsg(`Label sync failed: ${err.message}`);
    } finally {
      setTagging(false);
    }
  };

  const handleTagReleaseRisk = async (issueKey) => {
    setTaggingKey(issueKey);
    setStatusMsg('');
    try {
      const res = await invoke('tagReleaseRisk', { issueKey });
      const statusText = res?.labelUpdated === false ? 'already active on' : 'applied to';
      setStatusMsg(`Label "${res.appliedLabel}" ${statusText} ${issueKey}.`);

      if (res?.audit) {
        setData((prev) => {
          if (!prev?.issues) return prev;
          return {
            ...prev,
            issues: prev.issues.map((item) =>
              item.issueKey === issueKey ? { ...item, ...res.audit } : item
            )
          };
        });
      } else {
        await loadProject();
      }
    } catch (err) {
      setStatusMsg(`Failed to tag ${issueKey} with release-risk: ${err.message}`);
    } finally {
      setTaggingKey(null);
    }
  };

  useEffect(() => {
    loadProject();
  }, []);

  if (loading) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="medium" />
        <Text>Scanning project release readiness & Confluence links...</Text>
      </Inline>
    );
  }

  if (error) {
    return (
      <SectionMessage title="ContextRadar Scan Error" appearance="error">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }

  const allIssues = data?.issues || [];
  const riskTaggedCount = allIssues.filter((i) => Boolean(i.hasReleaseRiskTag)).length;

  const filteredIssues = allIssues.filter((item) => {
    if (filter === 'NO-GO') return item.score < 55;
    if (filter === 'CAUTION') return item.score >= 55 && item.score < 80;
    if (filter === 'GO') return item.score >= 80;
    if (filter === 'BLOCKERS') return (item.blockersCount || 0) > 0;
    if (filter === 'RISK_TAGGED') return Boolean(item.hasReleaseRiskTag);
    return true;
  });

  const gateAppearance =
    data.noGoCount > 0 || data.totalBlockers > 0
      ? 'error'
      : data.cautionCount > 0
      ? 'warning'
      : 'success';

  const gateTitle =
    data.noGoCount > 0 || data.totalBlockers > 0
      ? 'RELEASE GATE: HOLD — Resolve Active Blockers & NO-GO Tickets Before Deploying'
      : data.cautionCount > 0
      ? 'RELEASE GATE: REVIEW — Moderate Context Gaps Detected'
      : 'RELEASE GATE: CLEAR — All Audited Issues Meet Ship Threshold';

  const head = {
    cells: [
      { key: 'score', content: 'Score', isSortable: true },
      { key: 'verdict', content: 'Gate Verdict', isSortable: true },
      { key: 'issue', content: 'Ticket & Summary', isSortable: true },
      { key: 'owner', content: 'Owner', isSortable: true },
      { key: 'context', content: 'Context Signals' },
      { key: 'fix', content: 'Required Next Fix' },
      { key: 'actions', content: 'Actions' }
    ]
  };

  const rows = filteredIssues.map((item) => {
    const tone = item.score >= 80 ? 'success' : item.score >= 55 ? 'moved' : 'removed';
    const shortVerdict = item.score >= 80 ? 'GO' : item.score >= 55 ? 'CAUTION' : 'NO-GO';
    const topSignal = (item.findings || [])[0] || 'Checked';
    const topFix = (item.fixes || [])[0] || 'Ready for release';
    const isRowTagging = taggingKey === item.issueKey;
    const missingRunbook = Boolean(item.blastRadiusHigh) && !item.runbookVerified;

    return {
      key: item.issueKey,
      cells: [
        {
          key: String(item.score).padStart(3, '0'),
          content: <Strong>{item.score}/100</Strong>
        },
        {
          key: shortVerdict,
          content: (
            <Stack space="space.050">
              <Lozenge appearance={tone} isBold>{shortVerdict}</Lozenge>
              {item.hasReleaseRiskTag ? (
                <Lozenge appearance="removed">release-risk</Lozenge>
              ) : null}
              {missingRunbook ? (
                <Lozenge appearance="moved">RUNBOOK MISSING</Lozenge>
              ) : null}
            </Stack>
          )
        },
        {
          key: item.issueKey,
          content: (
            <Stack space="space.050">
              <Text><Strong>{item.issueKey}</Strong> — {item.summary}</Text>
              <Text>Status: {item.status}</Text>
            </Stack>
          )
        },
        {
          key: item.assigneeName,
          content: <Text>{item.assigneeName}</Text>
        },
        {
          key: `${item.issueKey}-sig`,
          content: (
            <Stack space="space.050">
              <Text>• {topSignal}</Text>
              <Text>• Jira Links: {item.linksCount || 0} | Confluence Docs: {item.confluenceCount || 0}</Text>
            </Stack>
          )
        },
        {
          key: `${item.issueKey}-fix`,
          content: <Text>{topFix}</Text>
        },
        {
          key: `${item.issueKey}-act`,
          content: (
            <Button
              appearance="default"
              isDisabled={isRowTagging || tagging || Boolean(item.hasReleaseRiskTag)}
              onClick={() => handleTagReleaseRisk(item.issueKey)}
            >
              {isRowTagging
                ? 'Tagging...'
                : item.hasReleaseRiskTag
                ? 'release-risk Tagged'
                : 'Tag Release Risk'}
            </Button>
          )
        }
      ]
    };
  });

  return (
    <Stack space="space.200">
      <SectionMessage title={gateTitle} appearance={gateAppearance}>
        <Text>
          Project <Strong>{data.projectKey}</Strong> • Average Readiness: <Strong>{data.avgScore}/100</Strong> • Scanned: <Strong>{data.totalScanned}</Strong> • Active Blockers: <Strong>{data.totalBlockers}</Strong> • Confluence-Linked Tickets: <Strong>{data.confluenceLinkedTotal || 0}</Strong>
        </Text>
      </SectionMessage>

      <Stack space="space.075">
        <Inline space="space.100" alignBlock="center" shouldWrap>
          <Text><Strong>Overall Release Readiness:</Strong> {data.avgScore}%</Text>
          <Lozenge appearance="success">GO: {data.goCount}</Lozenge>
          <Lozenge appearance="moved">CAUTION: {data.cautionCount}</Lozenge>
          <Lozenge appearance="removed">NO-GO: {data.noGoCount}</Lozenge>
          <Lozenge appearance="inprogress">BLOCKERS: {data.totalBlockers}</Lozenge>
          <Lozenge appearance="removed">RELEASE-RISK: {riskTaggedCount}</Lozenge>
        </Inline>
        <ProgressBar
          ariaLabel="Project release readiness score"
          value={(data.avgScore || 0) / 100}
          appearance={data.avgScore >= 80 ? 'success' : 'default'}
        />
      </Stack>

      <Inline space="space.100" shouldWrap>
        <Button appearance={filter === 'ALL' ? 'primary' : 'default'} onClick={() => setFilter('ALL')}>
          All ({data.totalScanned})
        </Button>
        <Button appearance={filter === 'NO-GO' ? 'primary' : 'default'} onClick={() => setFilter('NO-GO')}>
          NO-GO ({data.noGoCount})
        </Button>
        <Button appearance={filter === 'CAUTION' ? 'primary' : 'default'} onClick={() => setFilter('CAUTION')}>
          CAUTION ({data.cautionCount})
        </Button>
        <Button appearance={filter === 'GO' ? 'primary' : 'default'} onClick={() => setFilter('GO')}>
          GO ({data.goCount})
        </Button>
        <Button appearance={filter === 'BLOCKERS' ? 'primary' : 'default'} onClick={() => setFilter('BLOCKERS')}>
          Blockers ({data.totalBlockers})
        </Button>
        <Button appearance={filter === 'RISK_TAGGED' ? 'primary' : 'default'} onClick={() => setFilter('RISK_TAGGED')}>
          Risk Tagged ({riskTaggedCount})
        </Button>
        <Button appearance="subtle" isDisabled={tagging || Boolean(taggingKey)} onClick={loadProject}>
          Re-scan Project
        </Button>
        <Button appearance="warning" isDisabled={tagging || Boolean(taggingKey)} onClick={handleTagAll}>
          {tagging ? 'Syncing Labels...' : 'Sync Jira Gate Labels'}
        </Button>
      </Inline>

      {statusMsg ? (
        <SectionMessage appearance="information">
          <Text>{statusMsg}</Text>
        </SectionMessage>
      ) : null}

      <DynamicTable
        key={`table-${filter}`}
        head={head}
        rows={rows}
        rowsPerPage={10}
        defaultPage={1}
        emptyView={<Text>No issues match the {filter} filter.</Text>}
      />
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);