import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestServer, stopTestServer, signIn, seedId, db } from './helpers.js';

before(startTestServer);
after(stopTestServer);

const feedback = { score: 70, verdict: 'Hold', strengths: 'Clear arguments', gaps: 'Check roadmap ownership' };
const skill = { name: 'Design systems', category: 'technical', score: 90.25, evidence: 'Built accessible components' };
const endpoint = () => '/api/interviews/' + seedId('int-1') + '/scorecard';

test('reviewer-only form denies candidates, other tenants and unassigned experts', async () => {
  for (const who of [{ candidate: 'Maya Chen' }, 'Sam Iyer', 'Alex Morgan']) {
    const client = await signIn(who);
    assert.ok([403,404].includes((await client.get(endpoint())).status));
    assert.ok([403,404].includes((await client.post(endpoint(), feedback)).status));
  }
});

test('invalid and duplicate ratings are rejected before completing a call', async () => {
  const host = await signIn('Avery Brooks');
  const invalid = [
    ...['', null, false, 100.01, -1, 42.123].map(score => [{ ...skill, score }]),
    [{ ...skill, name: '  ' }], [{...skill, category: 'unrecognized'}],
    [skill, { ...skill, name: ' DESIGN   systems ' }], [{ ...skill, evidence: 'a'.repeat(2001) }],
    Array.from({ length: 31 }, (_, i) => ({ ...skill, name: 'Skill ' + i }))
  ];
  for (const criteria of invalid) {
    const result = await host.post(endpoint(), { ...feedback, criteria });
    assert.equal(result.status, 400, JSON.stringify(result.body));
  }
  assert.equal((await host.get('/api/interviews/' + seedId('int-1'))).body.statusCode, 'scheduled');
});

test('rated skills reach report, export and weighted leaderboard and survive editing', async () => {
  const host = await signIn('Avery Brooks'), recruiter = await signIn('Jordan Lee');
  const path = endpoint(), report = '/api/reports/' + seedId('int-1');
  const initial = await host.get(path);
  assert.equal(initial.status, 200);
  assert.match(initial.headers.get('cache-control'), /no-store/);
  assert.ok(initial.body.skills.includes('design systems'));
  assert.equal(initial.body.mine, null);
  const criteria = [skill, { name: 'Presentation', category: 'communication', score: 0, evidence: 'No examples' }];
  const input = { ...feedback, version: null, criteria, copilotAssisted: true, copilotPrompt: 'Reviewer context' };
  const attempts = await Promise.all([host.post(path, input), host.post(path, input)]);
  assert.deepEqual(attempts.map(r => r.status).sort(), [200,409]);
  const mine = (await host.get(path)).body.mine;
  assert.ok(mine.version);
  assert.deepEqual(mine, { ...input, version: mine.version });
  assert.equal((await recruiter.get(path)).body.mine, null);
  const interview = '/api/interviews/' + seedId('int-1');
  assert.equal((await host.get(interview)).body.hasMyScorecard, true);
  assert.equal((await recruiter.get(interview)).body.hasMyScorecard, false);
  const view = (await recruiter.get(report)).body;
  assert.deepEqual(view.scorecards[0].criteria, criteria);
  assert.ok(!JSON.stringify(view).includes(input.copilotPrompt));
  const exported = await recruiter.get(report + '/export.txt');
  assert.ok(exported.body.includes('Design systems [technical]: 90.25 — Built accessible components'));
  const { refreshJobScoreboard } = await import('../src/services/scoreboard.js');
  const total = () => db().withSystem(async tx => {
    await refreshJobScoreboard(tx, seedId('org-1'), seedId('job-2'));
    return tx.val('SELECT weighted_total_score FROM job_scoreboard_entries WHERE job_id=$1 AND candidate_id=$2',
      [seedId('job-2'), seedId('cand-1')]);
  });
  // No AI score for this candidate. Behavioral falls back to the overall human score.
  assert.equal(await total(), Math.round((45 * skill.score + 25 * feedback.score + 15 * 0) / 85 * 100) / 100);
  assert.equal((await host.post(path, { ...feedback, version: mine.version })).status, 200);
  const updated = (await host.get(path)).body.mine;
  assert.deepEqual(updated.criteria, criteria);
  assert.equal((await host.post(path, { ...mine, criteria: [] })).status, 409);
  assert.equal((await host.post(path, { ...feedback, version: updated.version, criteria: [] })).status, 200);
  assert.deepEqual((await host.get(path)).body.mine.criteria, []);
  assert.equal(await total(), feedback.score);
  assert.equal((await recruiter.post(path, { ...feedback, version: null, criteria: [skill] })).status, 200);
  assert.deepEqual((await host.get(path)).body.mine.criteria, []);
  assert.deepEqual((await recruiter.get(path)).body.mine.criteria, [skill]);
});

test('assigned external expert can edit ratings without a second payout', async () => {
  const expert = await signIn('Alex Morgan'), id = seedId('int-1');
  await db().withSystem(tx => tx.query('UPDATE interviews SET interviewer_user_id=$1 WHERE id=$2', [seedId('u-alex'), id]));
  const path = endpoint();
  assert.equal((await expert.post(path, { ...feedback, version: null, criteria: [skill] })).status, 200);
  const saved = (await expert.get(path)).body.mine;
  const changed = { ...skill, score: 77 };
  assert.equal((await expert.post(path, { ...saved, criteria: [changed] })).status, 200);
  assert.deepEqual((await expert.get(path)).body.mine.criteria, [changed]);
  assert.equal(await db().withSystem(tx => tx.val('SELECT count(*) FROM expert_payouts WHERE interview_id=$1', [id])), 1);
});
