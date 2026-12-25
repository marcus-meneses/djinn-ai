(() => {
  const docs = window.DJINN_DOCS || {};
  const contentEl = document.getElementById('content');
  const sidebarEl = document.getElementById('sidebar');
  const menuBtn = document.getElementById('menu-toggle');
  const themeBtn = document.getElementById('theme-toggle');
  const pmButtons = document.querySelectorAll('.pm-btn');

  let currentPm = localStorage.getItem('djinn-docs-pm') || 'npm';

  // Render all documentation sections cleanly into the main container.
  contentEl.innerHTML = [
    docs.overview || '',
    docs.concepts || '',
    docs.packages || '',
    docs.gettingStarted || '',
    docs.reference || '',
  ].join('\n');

  // Lightweight, safe TypeScript syntax highlighter.
  function highlightTs(source) {
    const escaped = source
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');

    const tokens = [];
    const placeholder = (cls, text) => {
      const id = `@@TOK_${tokens.length}@@`;
      tokens.push(`<span class="${cls}">${text}</span>`);
      return id;
    };

    let out = escaped
      .replace(/(\/\/[^\n]*)/g, m => placeholder('tok-com', m))
      .replace(/(`(?:\\.|[^`\\])*`|'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*")/g, m => placeholder('tok-str', m))
      .replace(
        /\b(import|export|from|class|extends|implements|interface|type|const|let|async|await|return|new|if|else|readonly|private|static|void|true|false|null)\b/g,
        '<span class="tok-kw">$1</span>',
      )
      .replace(
        /\b(DjinnLlm|DjinnDecision|DjinnEngine|DjinnError|DecisionError|Flow|Step|SubStep|State|Agent|StatefulAgent|StatelessAgent|AgentManager|Toolbox|BaseTool|ToolProvider|CodeTool|LocalTool|Mcp|Tool|McpServer|Dispatcher|DispatcherTool|DispatcherOptions|DispatcherToolOptions|LlmModel|OpenAIModel|GeminiModel|AnthropicModel|DecisionModel|TypesafeDecisionModel|GeminiDecisionModel|StoreAdapter|FileStoreAdapter|RamStoreAdapter|RedisStoreAdapter|MemoirStoreAdapter|PostgresStoreAdapter|MysqlStoreAdapter|FlowStore|FlowSession|AgentStore|AgentSession|MemoryStore|MemoryEntry|MemoryRecord|InteractionStore|InteractionEntry|InteractionRecord|EventStream|ModelUsage|ModelResponse|ActResult|AgentResult|RuntimeAdapter|StepContext|StepResult|Promise|Record|string|number|boolean)\b/g,
        '<span class="tok-type">$1</span>',
      )
      .replace(/\b(\d+(?:\.\d+)?)\b/g, '<span class="tok-num">$1</span>');

    tokens.forEach((html, i) => {
      out = out.replace(`@@TOK_${i}@@`, html);
    });
    return out;
  }

  // Highlight code blocks and wire copy buttons.
  contentEl.querySelectorAll('pre code.lang-ts').forEach(codeEl => {
    const raw = codeEl.textContent || '';
    codeEl.dataset.raw = raw;
    codeEl.innerHTML = highlightTs(raw);
  });

  function copyText(text, btn) {
    const finish = () => {
      const original = btn.textContent;
      btn.textContent = 'Copied';
      setTimeout(() => { btn.textContent = original; }, 1400);
    };
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(finish, finish);
    } else {
      finish();
    }
  }

  contentEl.querySelectorAll('.code-wrap').forEach(wrap => {
    const btn = wrap.querySelector('.copy-btn');
    const codeEl = wrap.querySelector('pre code');
    if (btn && codeEl) {
      btn.addEventListener('click', () => copyText(codeEl.dataset.raw || codeEl.textContent || '', btn));
    }
  });

  // Render synchronized npm / yarn installation snippets.
  function renderInstallSlots() {
    contentEl.querySelectorAll('.install-slot').forEach(slot => {
      const pkg = slot.dataset.pkg || '';
      const cmd = currentPm === 'yarn' ? `yarn add ${pkg}` : `npm install ${pkg}`;
      slot.innerHTML = `
        <div style="display:flex;align-items:center;justify-content:space-between;gap:8px;">
          <code>${cmd}</code>
          <button class="copy-btn" type="button">Copy</button>
        </div>
      `;
      const btn = slot.querySelector('.copy-btn');
      btn.addEventListener('click', () => copyText(cmd, btn));
    });
    pmButtons.forEach(btn => btn.classList.toggle('active', btn.dataset.pm === currentPm));
  }

  pmButtons.forEach(btn => {
    btn.addEventListener('click', () => {
      currentPm = btn.dataset.pm || 'npm';
      localStorage.setItem('djinn-docs-pm', currentPm);
      renderInstallSlots();
    });
  });
  renderInstallSlots();

  // Interactive tabs (e.g. DjinnLlm vs DjinnDecision).
  contentEl.querySelectorAll('.tabs').forEach(tabContainer => {
    const buttons = tabContainer.querySelectorAll('.tab-btn');
    const panels = tabContainer.querySelectorAll('.tab-panel');
    buttons.forEach(btn => {
      btn.addEventListener('click', () => {
        const target = btn.dataset.tab;
        buttons.forEach(b => b.classList.toggle('active', b.dataset.tab === target));
        panels.forEach(p => p.classList.toggle('active', p.dataset.tab === target));
      });
    });
  });

  // Live API reference search filter.
  const searchInput = document.getElementById('ref-search');
  if (searchInput) {
    const items = contentEl.querySelectorAll('.ref-item');
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      items.forEach(row => {
        const hay = `${row.dataset.search || ''} ${row.textContent || ''}`.toLowerCase();
        row.classList.toggle('hidden', q.length > 0 && !hay.includes(q));
      });
    });
  }

  // Theme toggle.
  const savedTheme = localStorage.getItem('djinn-docs-theme');
  if (savedTheme === 'light' || savedTheme === 'dark') {
    document.documentElement.setAttribute('data-theme', savedTheme);
  }
  themeBtn?.addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'light' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', next);
    localStorage.setItem('djinn-docs-theme', next);
  });

  // Mobile sidebar toggle.
  menuBtn?.addEventListener('click', () => sidebarEl?.classList.toggle('open'));

  // Active link highlighting on click & scroll.
  const navLinks = [...document.querySelectorAll('.nav-link')];
  const targets = navLinks
    .map(link => ({ link, el: document.querySelector(link.getAttribute('href') || '') }))
    .filter(item => item.el);

  navLinks.forEach(link => {
    link.addEventListener('click', () => {
      sidebarEl?.classList.remove('open');
      navLinks.forEach(l => l.classList.toggle('active', l === link));
    });
  });

  const updateActiveOnScroll = () => {
    const offset = 110;
    let activeItem = targets[0];
    for (const item of targets) {
      if (item.el.getBoundingClientRect().top <= offset) {
        activeItem = item;
      }
    }
    if (activeItem) {
      navLinks.forEach(l => l.classList.toggle('active', l === activeItem.link));
    }
  };
  window.addEventListener('scroll', updateActiveOnScroll, { passive: true });
  updateActiveOnScroll();
})();
