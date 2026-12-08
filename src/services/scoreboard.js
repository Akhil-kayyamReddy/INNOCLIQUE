// Per-job candidate leaderboard (job_scoreboard_entries), recomputed from
// scorecards, AI reports and anti-spoof events. Called by the worker
// (refresh_job_scoreboard) and directly after seeding.

export async function ensureScoreboardConfig(db, tenantId, jobId) {
  await db.query(
    `INSERT INTO job_scoreboard_configs (job_id, tenant_id) VALUES ($1, $2) ON CONFLICT (job_id) DO NOTHING`,
    [jobId, tenantId]
  );
}

export async function refreshJobScoreboard(db, tenantId, jobId) {
  await ensureScoreboardConfig(db, tenantId, jobId);
  const cfg = await db.one('SELECT * FROM job_scoreboard_configs WHERE job_id = $1', [jobId]);
  const apps = await db.many(
    `SELECT a.id, a.candidate_id, a.ai_match_score, a.stage,
       (SELECT AVG(r.overall_ai_score) FROM ai_interview_reports r JOIN interviews i ON i.id = r.interview_id
          WHERE i.application_id = a.id AND i.interview_mode IN ('ai_voice','ai_avatar')) AS ai_screening,
       (SELECT AVG(s.overall_score) FROM scorecards s JOIN interviews i ON i.id = s.interview_id
          WHERE s.application_id = a.id AND i.interview_mode = 'human_video') AS human_avg,
       (SELECT AVG(s.overall_score) FROM scorecards s JOIN interviews i ON i.id = s.interview_id
          WHERE s.application_id = a.id AND i.interview_mode <> 'human_video') AS ai_scorecard_avg,
       (SELECT json_object_agg(category, avg) FROM (
          SELECT cr.category, AVG(cr.rating_score) AS avg FROM scorecard_criteria_ratings cr
          JOIN scorecards s ON s.id = cr.scorecard_id WHERE s.application_id = a.id GROUP BY cr.category) c) AS cats,
       (SELECT COUNT(*) FROM interviews i WHERE i.application_id = a.id AND i.status = 'completed') AS rounds_completed,
       (SELECT CASE WHEN bool_or(e.is_spoof_detected) THEN 'flagged' WHEN COUNT(*) > 0 THEN 'verified' ELSE 'pending' END
          FROM anti_spoof_events e JOIN interviews i ON i.id = e.interview_id WHERE i.application_id = a.id) AS spoof,
       (SELECT s.recommendation FROM scorecards s WHERE s.application_id = a.id ORDER BY s.submitted_at DESC LIMIT 1) AS verdict
     FROM applications a WHERE a.job_id = $1`,
    [jobId]
  );

  for (const a of apps) {
    const screening = a.ai_screening ?? a.ai_scorecard_avg;
    const human = a.human_avg;
    const cats = a.cats || {};
    // Category components fall back to the human round average when no per-criterion ratings exist.
    const parts = [
      [cfg.technical_weight_pct, cats.technical ?? human],
      [cfg.behavioral_weight_pct, cats.behavioral ?? human],
      [cfg.communication_weight_pct, cats.communication ?? human],
      [cfg.ai_screening_weight_pct, screening]
    ].filter(([, v]) => v !== null && v !== undefined);
    const wsum = parts.reduce((s, [w]) => s + w, 0);
    const total = wsum ? parts.reduce((s, [w, v]) => s + w * Number(v), 0) / wsum : 0;
    const verdict = a.stage === 'hired' ? 'hired' : a.verdict;
    await db.query(
      `INSERT INTO job_scoreboard_entries
         (tenant_id, job_id, application_id, candidate_id, ai_match_score, ai_screening_score, human_round_avg_score,
          weighted_total_score, rounds_completed, anti_spoof_status, final_verdict, refreshed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,NOW())
       ON CONFLICT (application_id) DO UPDATE SET
         ai_match_score = EXCLUDED.ai_match_score, ai_screening_score = EXCLUDED.ai_screening_score,
         human_round_avg_score = EXCLUDED.human_round_avg_score, weighted_total_score = EXCLUDED.weighted_total_score,
         rounds_completed = EXCLUDED.rounds_completed, anti_spoof_status = EXCLUDED.anti_spoof_status,
         final_verdict = EXCLUDED.final_verdict, refreshed_at = NOW()`,
      [tenantId, jobId, a.id, a.candidate_id, a.ai_match_score, screening, human,
        Math.round(total * 100) / 100, a.rounds_completed, a.spoof || 'pending', verdict]
    );
  }
  // Dense ranking by weighted total (ties share a rank).
  await db.query(
    `UPDATE job_scoreboard_entries e SET rank_position = r.rnk
     FROM (SELECT id, DENSE_RANK() OVER (ORDER BY weighted_total_score DESC) AS rnk
           FROM job_scoreboard_entries WHERE job_id = $1) r
     WHERE e.id = r.id`,
    [jobId]
  );
}
