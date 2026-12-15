// An original SVG interviewer. Speech events drive the mouth and head motion.
export const avatar = `
<svg viewBox="0 0 240 240" id="heroAvatar" class="interviewer" role="img" aria-label="Virtual interviewer">
  <defs>
    <linearGradient id="sky" x2=".9" y2="1"><stop stop-color="#7be6dd"/><stop offset="1" stop-color="#5364b6"/></linearGradient>
    <linearGradient id="jacket" x2="1" y2=".4"><stop stop-color="#162548"/><stop offset="1" stop-color="#344e83"/></linearGradient>
    <clipPath id="portrait"><circle cx="120" cy="120" r="116"/></clipPath>
  </defs>
  <g clip-path="url(#portrait)">
    <path fill="url(#sky)" d="M0 0h240v240H0z"/>
    <circle cx="120" cy="126" r="92" fill="none" stroke="#fff" opacity=".3"/>
    <path fill="#1d1931" d="M59 103Q49 22 121 22Q192 21 182 110L203 213H37Z"/>
    <path fill="url(#jacket)" d="M19 247Q22 182 98 174H142Q220 182 221 247Z"/>
    <path fill="#f5f8ff" d="M87 178L120 242L153 178Z"/>
    <path fill="#ba6c53" d="M98 144H142V179L120 202L98 179Z"/>
    <g class="portrait-head">
      <g fill="#da8c69"><ellipse cx="68" cy="111" rx="10" ry="15"/><ellipse cx="172" cy="111" rx="10" ry="15"/></g>
      <path fill="#efae82" d="M68 83Q66 40 120 39Q174 40 172 83L168 119Q163 152 128 166Q120 169 112 166Q77 152 72 119Z"/>
      <path fill="#211d36" d="M63 100Q45 22 121 22Q190 21 178 106Q145 86 132 55Q105 83 63 100"/>
      <path d="M85 95Q95 89 105 94M135 94Q145 89 155 95" stroke="#513444" fill="none" stroke-width="4" stroke-linecap="round"/>
      <g class="eyes" fill="#2d2237"><ellipse cx="97" cy="106" rx="5" ry="6"/><ellipse cx="143" cy="106" rx="5" ry="6"/></g>
      <path d="M119 110L115 122L123 123" stroke="#c47d62" fill="none" stroke-linecap="round" stroke-width="3"/>
      <path class="voice-mouth" d="M104 134Q120 139 136 134Q120 150 104 134" fill="#792f47"/>
      <g fill="#f8db92"><circle cx="68" cy="126" r="4"/><circle cx="172" cy="126" r="4"/></g>
    </g>
  </g>
</svg>`;
