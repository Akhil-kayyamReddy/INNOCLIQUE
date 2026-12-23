import {api, $, esc, refresh} from '../core.js';

const origins = {
  referral:'Employee referral', job_board:'Job board', careers_site:'Careers site',
  outreach:'Direct outreach', agency:'Agency', campus:'Campus', other:'Other'
};
const labels = {...origins, unknown:'Unknown', manual:'Manual entry', csv_import:'CSV import', ats_api:'ATS API', copilot:'Copilot'};
const number = n => n.toLocaleString('en-IN');
const percent = (n,total) => total ? Number((100*n/total).toFixed(1))+'%' : '—';

function sourceOptions(current) {
  return Object.entries(origins).map(([key,name])=>`<option value="${key}" ${current===key?'selected':''}>${name}</option>`).join('');
}

export function sourceEditor(application) {
  return `<label class="inline-label">Recruiting source
    <select class="input input-sm" data-source-app="${esc(application.id)}" aria-label="Recruiting source for ${esc(application.jobTitle)}">
      <option value="">Unknown</option>${sourceOptions(application.acquisitionSource)}
    </select></label>`;
}

export function sourceField(batch=false) {
  return `<div class="field"><label for="acquisitionSource">Recruiting source${batch?' for this batch':''} (optional)</label>
    <select id="acquisitionSource" class="input" name="acquisitionSource">
    <option value="">${batch?'Mixed or unknown':'Unknown'}</option>
    ${sourceOptions()}
    </select></div>`;
}

function funnel(t) {
  const stages = [
    ['Applications',t.applications],['Interview arranged',t.arranged],
    ['Interview completed',t.completed],['Scorecard submitted',t.scored]
  ];
  return `<section class="card">
    <div class="card-head"><div><h2>Interview conversion</h2><p>Bar length shows the share of all applications.</p></div></div>
    ${stages.map(([label,n],i)=>`<div class="ha-step">
      <div><b>${label}</b><strong>${number(n)}</strong></div>
      <div class="ha-track"><span style="width:${100*n/t.applications}%"></span></div>
      <small>${percent(n,t.applications)} of applications${i && stages[i-1][1]?' · '+percent(n,stages[i-1][1])+' of previous step':''}</small>
    </div>`).join('')}
  </section>`;
}

function mix(rows, channels) {
  const total = rows.reduce((n,r)=>n+r.applications,0);
  return `<div class="card-head"><div><h2>${channels?'Entry methods':'Source mix'}</h2>
    <p>${channels?'How applications were added to the workspace.':'Share of applications by recruiting source.'}</p></div></div>
    ${rows.map(r=>`<div class="ha-source"><span>${esc(labels[r.name])}</span>
      <div class="ha-track"><span style="width:${100*r.applications/total}%"></span></div>
      <b>${number(r.applications)}</b><small>${percent(r.applications,total)}</small></div>`).join('')}`;
}

function breakdown(rows, channels) {
  return `<div class="table-wrap"><table class="ha-table">
    <thead><tr><th>${channels?'Entry method':'Recruiting source'}</th><th>Applied</th><th>Arranged</th><th>Completed</th>
      <th>Scored</th><th>Hired</th><th>Completion</th></tr></thead>
    <tbody>${rows.map(row=>`<tr><th scope="row">${esc(labels[row.name])}</th>
      ${['applications','arranged','completed','scored','hired'].map(m=>`<td data-label="${m}">${number(row[m])}</td>`).join('')}
      <td data-label="Completion"><strong>${percent(row.completed,row.applications)}</strong></td></tr>`).join('')}</tbody></table></div>`;
}

function download(data, filters) {
  const rows = [['Job ID','From','To','Time zone','Grouping','Name','Applications','Arranged','Completed','Scored','Hired','Completion %']];
  for(const key of ['sources','channels']) {
    for(const r of data[key]) rows.push([filters.get('jobId')||'All',filters.get('from')||'',filters.get('to')||'',data.timezone,
      key,labels[r.name],r.applications,r.arranged,r.completed,r.scored,r.hired,percent(r.completed,r.applications)]);
  }
  const csv = rows.map(row=>row.map(v=>'"'+String(v).replaceAll('"','""')+'"').join(',')).join('\r\n');
  const link = document.createElement('a');
  link.href = URL.createObjectURL(new Blob([csv],{type:'text/csv;charset=utf-8'}));
  link.download = 'hiring-analytics.csv';
  link.click();
  setTimeout(()=>URL.revokeObjectURL(link.href),1000);
}

export async function hiringAnalytics({query}) {
  const filters = new URLSearchParams();
  for (const key of ['jobId','from','to']) if (query.get(key)) filters.set(key,query.get(key));
  const data = await api('/hiring-analytics?'+filters);
  const {totals:t,jobs,sources,channels,timezone} = data;
  const jobId = filters.get('jobId')?.toLowerCase();
  const unknown = sources.find(r=>r.name==='unknown')?.applications || 0;
  const byEntry = query.has('group') ? query.get('group')==='channels' : unknown === t.applications;
  const rows = byEntry ? channels : sources;
  const stats = [
    ['Applications', number(t.applications), 'One per candidate and job'],
    ['Interview arranged', percent(t.arranged,t.applications), number(t.arranged)+' applications'],
    ['Interview completed', percent(t.completed,t.applications), number(t.completed)+' applications'],
    ['Hired', percent(t.hired,t.applications), number(t.hired)+' marked as hired']
  ];
  return {
    crumb:'Hiring Analytics',
    html:`<div class="hiring-analytics">
      <div class="page-head"><div><h1>Hiring Analytics</h1><p>Compare recruiting sources and follow applications through interviews.</p></div>
        <div class="btn-row"><select id="haGroup" class="input" aria-label="Group performance by" ${!t.applications?'disabled':''}>
          <option value="sources">Recruiting source</option><option value="channels" ${byEntry?'selected':''}>Entry method</option></select>
        <button class="btn btn-sm" id="haExport" ${!t.applications?'disabled':''}>Export CSV</button></div></div>
      <form class="card ha-filters" id="haFilters">
        <label class="field">Job<select name="jobId" class="input"><option value="">All jobs</option>
          ${jobs.map(j=>`<option value="${esc(j.id)}" ${jobId===j.id?'selected':''}>${esc(j.title)}</option>`).join('')}</select></label>
        <label class="field">Applied from<input type="date" class="input" name="from" value="${esc(filters.get('from'))}"></label>
        <label class="field">Applied through<input type="date" class="input" name="to" value="${esc(filters.get('to'))}"></label>
        <div class="btn-row"><button class="btn btn-primary" type="submit">Apply</button><a href="#/analytics" id="haReset" class="btn">Reset</a></div>
      </form>
      ${t.applications?`<div class="metrics">${stats.map(([label,value,caption])=>`<div class="metric static">
        <span>${label}</span><strong>${value}</strong><small>${caption}</small></div>`).join('')}</div>
      <div class="ha-charts">${funnel(t)}
        <section class="card"><div id="haMix">${mix(rows,byEntry)}</div>
          ${unknown?`<p class="sub">${number(unknown)} ${unknown===1?'application has':'applications have'} no recorded recruiting source.
            Update the source under Applications in the <a href="#/candidates">candidate profile</a>.</p>`:''}
        </section>
      </div>
      <section class="card"><div class="card-head"><div><h2>Conversion by group</h2>
        <p>Completion is the percentage of applications with at least one completed interview.</p></div></div>
        <div id="haResults">${breakdown(rows,byEntry)}</div>
      </section>`:`<section class="card"><h2>No applications match these filters</h2><p class="sub">Try another job or a wider date range.</p></section>`}
      <p class="sub">Application dates use ${esc(timezone)}. Outcomes include later activity. Each application counts once per step, even across multiple rounds.
        Arranged includes invitations and cancelled interviews. Hiring reflects the current application stage.</p>
      </div>`,
    mount(root) {
      const form = $('#haFilters',root);
      const {from,to} = form.elements;
      form.oninput = () => to.setCustomValidity('');
      form.onsubmit = e => {
        e.preventDefault();
        if (from.value && to.value && from.value>to.value) {
          to.setCustomValidity('Choose an end date on or after the start date.');
          return to.reportValidity();
        }
        const values = new URLSearchParams(new FormData(form));
        for(const key of ['jobId','from','to']) if (!values.get(key)) values.delete(key);
        if (query.has('group')) values.set('group',query.get('group'));
        const hash = '#/analytics'+(values.size?'?'+values:'');
        if (hash===location.hash) refresh();
        else location.hash=hash;
      };
      $('#haReset',root).onclick = () => { if(location.hash==='#/analytics') refresh(); };
      $('#haExport',root).onclick = () => download(data,filters);
      const group = $('#haGroup',root);
      if (group) group.onchange = () => {
        const byChannel = group.value==='channels';
        query.set('group',group.value);
        history.replaceState(null,'','#/analytics?'+query);
        $('#haMix',root).innerHTML = mix(byChannel?channels:sources,byChannel);
        $('#haResults',root).innerHTML = breakdown(byChannel?channels:sources,byChannel);
      };
    }
  };
}
