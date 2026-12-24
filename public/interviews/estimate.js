// Monthly labour value only. A credit is not necessarily one interview.
export function estimate(volume,before,after,hourly,cost) {
  if (![volume,before,after,hourly,cost].every(n=>Number.isFinite(n) && n>=0)) return null;
  const minutes=volume*(before-after);
  const net=minutes*hourly/60-cost;
  return {hours:minutes/60,net,roi:cost>0 ? net/cost*100 : null};
}
