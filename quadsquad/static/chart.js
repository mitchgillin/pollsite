/* QuadSquad chart: a 2-D quadrant.
 *   modes:
 *     - host:     read-only, displays entries (animated reveal)
 *     - readonly: read-only, no interactions
 *     - player:   one draggable handle; emits position changes
 *
 * Coordinates are normalized so (-1, -1) is bottom-left and (1, 1) is top-right.
 */
(() => {
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));

  const buildShell = (root) => {
    root.innerHTML = '';
    const axis = (cls) => {
      const el = document.createElement('div');
      el.className = `chart__axis chart__axis--${cls}`;
      return el;
    };
    const xleft = axis('xleft');
    const xright = axis('xright');
    const ytop = axis('ytop');
    const ybottom = axis('ybottom');
    root.appendChild(xleft);
    root.appendChild(xright);
    root.appendChild(ytop);
    root.appendChild(ybottom);

    const entries = document.createElement('div');
    entries.className = 'chart__entries';
    root.appendChild(entries);

    return { xleft, xright, ytop, ybottom, entries };
  };

  const create = (root, opts = {}) => {
    const mode = opts.mode || 'readonly';
    const parts = buildShell(root);

    const labels = { x_left: '', x_right: '', y_top: '', y_bottom: '' };
    let entries = [];
    let ghostMode = false;
    let position = null; // {x, y} for player mode
    const changeListeners = [];

    const renderLabels = () => {
      parts.xleft.textContent = labels.x_left;
      parts.xright.textContent = labels.x_right;
      parts.ytop.textContent = labels.y_top;
      parts.ybottom.textContent = labels.y_bottom;
    };

    const placeEntry = (entry, animateDelay = null) => {
      const el = document.createElement('div');
      el.className = 'chart__entry' + (ghostMode ? ' chart__entry--ghost' : '');
      el.style.left = `${(entry.x + 1) * 50}%`;
      el.style.top  = `${(1 - entry.y) * 50}%`;

      const dot = document.createElement('div');
      dot.className = 'chart__entry-dot';
      dot.style.background = entry.color || '#6366f1';
      el.appendChild(dot);

      if (!ghostMode) {
        const label = document.createElement('div');
        label.className = 'chart__entry-label';
        label.textContent = entry.label;
        el.appendChild(label);
      }

      if (animateDelay !== null) {
        el.style.animationDelay = `${animateDelay}ms`;
      } else {
        el.style.animation = 'none';
      }
      parts.entries.appendChild(el);
    };

    const renderEntries = (animate = false) => {
      parts.entries.innerHTML = '';
      // re-add player handle below if needed
      if (animate) {
        const order = entries.map((_, i) => i);
        for (let i = order.length - 1; i > 0; i--) {
          const j = Math.floor(Math.random() * (i + 1));
          [order[i], order[j]] = [order[j], order[i]];
        }
        const step = entries.length > 12 ? 60 : 90;
        order.forEach((idx, n) => placeEntry(entries[idx], n * step));
      } else {
        entries.forEach((e) => placeEntry(e, null));
      }
      if (handle) parts.entries.appendChild(handle);
    };

    // ---- player drag handle ----
    let handle = null;
    if (mode === 'player') {
      handle = document.createElement('div');
      handle.className = 'chart__handle chart__handle--hidden';
      parts.entries.appendChild(handle);

      const setHandle = (x, y) => {
        position = { x: clamp(x, -1, 1), y: clamp(y, -1, 1) };
        handle.style.left = `${(position.x + 1) * 50}%`;
        handle.style.top  = `${(1 - position.y) * 50}%`;
        handle.classList.remove('chart__handle--hidden');
        for (const fn of changeListeners) fn(position);
      };

      const fromEvent = (ev) => {
        const rect = root.getBoundingClientRect();
        const px = ev.clientX - rect.left;
        const py = ev.clientY - rect.top;
        const x = (px / rect.width) * 2 - 1;
        const y = 1 - (py / rect.height) * 2;
        return { x, y };
      };

      let pointerId = null;
      root.addEventListener('pointerdown', (ev) => {
        ev.preventDefault();
        pointerId = ev.pointerId;
        if (root.setPointerCapture) {
          try { root.setPointerCapture(ev.pointerId); } catch (_) {}
        }
        const { x, y } = fromEvent(ev);
        setHandle(x, y);
      });
      root.addEventListener('pointermove', (ev) => {
        if (pointerId !== ev.pointerId) return;
        ev.preventDefault();
        const { x, y } = fromEvent(ev);
        setHandle(x, y);
      });
      const stop = () => { pointerId = null; };
      root.addEventListener('pointerup', stop);
      root.addEventListener('pointercancel', stop);
    }

    return {
      setLabels(s) {
        labels.x_left = s.x_left || '';
        labels.x_right = s.x_right || '';
        labels.y_top = s.y_top || '';
        labels.y_bottom = s.y_bottom || '';
        renderLabels();
      },
      setEntries(list, options = {}) {
        ghostMode = !!options.ghost;
        entries = list || [];
        renderEntries(!!options.animate && !ghostMode);
      },
      hasPosition() { return position !== null; },
      getPosition() { return position ? { ...position } : null; },
      clearPosition() {
        position = null;
        if (handle) handle.classList.add('chart__handle--hidden');
      },
      onChange(fn) { changeListeners.push(fn); },
    };
  };

  window.QuadSquadChart = { create };
})();
