// Every line has a matching local audio clip. Regenerate with scripts/practice-audio.mjs.
export const lines = {
  project: 'Tell me about a recent project. What was your role, and what problem did you solve?',
  decision: 'Thanks for sharing that. What was the hardest decision you made, and what alternatives did you consider?',
  team: 'You mentioned working with others. What was your own contribution, and how did you handle a disagreement?',
  software: 'You mentioned a technical project. Which design choice was hardest, and what did you give up by choosing it?',
  impact: 'How did you know the solution worked? What would you change if you did it again?',
  numbers: 'You mentioned a number. How did you measure that result, and what did you compare it with?',
  learning: 'Looking back on that decision, what did you learn? What would you do differently next time?',
  finish: 'Thank you. That completes our practice interview. You can review your answers or start again.',
};

export function followUp(step, answer) {
  if (step === 0) return 'project';
  if (step === 3) return 'finish';
  if (step === 1) {
    if (/\b(team|colleagues?|teammates?|collaborated|we|together)\b/i.test(answer)) return 'team';
    if (/\b(software|database|api|app|web|application|code|website|server|react|python|backend|frontend|dashboard)\b/i.test(answer)) return 'software';
    return 'decision';
  }
  if (/\d/.test(answer)) return 'numbers';
  if (/\b(decided|chose|decision|selected|tradeoff|choice)\b/i.test(answer)) return 'learning';
  return 'impact';
}
