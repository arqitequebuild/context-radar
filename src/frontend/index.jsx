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
  Spinner
} from '@forge/react';
import { invoke } from '@forge/bridge';

const App = () => {
  const [data, setData] = useState(null);
  const [loading, setLoading] = useState(true);
  const [posting, setPosting] = useState(false);
  const [labeling, setLabeling] = useState(false);
  const [taggingRisk, setTaggingRisk] = useState(false);
  const [feedback, setFeedback] = useState('');
  const [error, setError] = useState(null);

  const loadIssue = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await invoke('getContextRadar');
      setData(res);
    } catch (err) {
      setError(err.message || 'Failed to audit issue');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadIssue();
  }, []);

  const handlePostGate = async () => {
    setPosting(true);
    setFeedback('');
    try {
      const res = await invoke('postDecisionGate', data);
      const verb =
        res?.action === 'unchanged'
          ? 'Verified existing'
          : res?.action === 'updated'
          ? 'Updated'
          : 'Posted';
      setFeedback(`${verb} Decision Gate audit comment on ${data.issueKey}.`);
      await loadIssue();
    } catch (err) {
      setFeedback(`Error posting comment: ${err.message}`);
    } finally {
      setPosting(false);
    }
  };

  const handleApplyLabel = async () => {
    setLabeling(true);
    setFeedback('');
    try {
      const res = await invoke('applyGateLabel', { issueKey: data.issueKey });
      const statusText = res?.updated === false ? 'already active on' : 'applied to';
      setFeedback(`Label "${res.appliedLabel}" ${statusText} ${data.issueKey}.`);
      await loadIssue();
    } catch (err) {
      setFeedback(`Error applying label: ${err.message}`);
    } finally {
      setLabeling(false);
    }
  };

  const handleTagReleaseRisk = async () => {
    setTaggingRisk(true);
    setFeedback('');
    try {
      const res = await invoke('tagReleaseRisk', { issueKey: data.issueKey });
      const statusText = res?.labelUpdated === false ? 'already active on' : 'applied to';
      setFeedback(`Label "${res.appliedLabel}" ${statusText} ${data.issueKey}.`);
      await loadIssue();
    } catch (err) {
      setFeedback(`Error tagging release risk: ${err.message}`);
    } finally {
      setTaggingRisk(false);
    }
  };

  if (loading) {
    return (
      <Inline space="space.100" alignBlock="center">
        <Spinner size="small" />
        <Text>Auditing issue context...</Text>
      </Inline>
    );
  }

  if (error) {
    return (
      <SectionMessage title="Audit Error" appearance="error">
        <Text>{error}</Text>
      </SectionMessage>
    );
  }

  const appearance = data.score >= 80 ? 'success' : data.score >= 55 ? 'warning' : 'error';

  return (
    <Stack space="space.150">
      <SectionMessage title={`${data.verdict} (${data.score}/100)`} appearance={appearance}>
        <Text>
          Risk: <Strong>{data.riskLevel}</Strong> • Jira Links:{' '}
          <Strong>{data.linksCount || 0}</Strong> • Confluence Docs:{' '}
          <Strong>{data.confluenceCount || 0}</Strong>
        </Text>
      </SectionMessage>

      <ProgressBar
        ariaLabel="Issue readiness score"
        value={(data.score || 0) / 100}
        appearance={data.score >= 80 ? 'success' : 'default'}
      />

      <Stack space="space.050">
        <Text>
          <Strong>Context Findings:</Strong>
        </Text>
        {(data.findings || []).map((f, idx) => (
          <Text key={`f-${idx}`}>• {f}</Text>
        ))}
      </Stack>

      {(data.fixes || []).length > 0 ? (
        <Stack space="space.050">
          <Text>
            <Strong>Recommended Next Fixes:</Strong>
          </Text>
          {data.fixes.map((fix, idx) => (
            <Text key={`fix-${idx}`}>→ {fix}</Text>
          ))}
        </Stack>
      ) : null}

      <Inline space="space.100" shouldWrap>
        <Button appearance="primary" isDisabled={posting} onClick={handlePostGate}>
          {posting ? 'Posting...' : 'Post Decision Gate'}
        </Button>
        <Button
          appearance="default"
          isDisabled={taggingRisk || data.hasReleaseRiskTag}
          onClick={handleTagReleaseRisk}
        >
          {taggingRisk
            ? 'Tagging...'
            : data.hasReleaseRiskTag
            ? 'release-risk Tagged'
            : 'Tag Release Risk'}
        </Button>
        <Button appearance="default" isDisabled={labeling} onClick={handleApplyLabel}>
          {labeling ? 'Tagging...' : `Apply ${data.gateLabel}`}
        </Button>
        <Button appearance="subtle" onClick={loadIssue}>
          Re-audit
        </Button>
      </Inline>

      {feedback ? <Lozenge appearance="inprogress">{feedback}</Lozenge> : null}
    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);