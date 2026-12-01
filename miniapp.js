(() => {
  'use strict';

  const tg = window.Telegram?.WebApp;
  tg?.ready();
  tg?.expand();

  const $ = (selector, root = document) => root.querySelector(selector);
  const initData = tg?.initData || '';
  const telegramUser = tg?.initDataUnsafe?.user || null;
  const adminId = String(window.BABY_GIFT_ADMIN_ID || '');
  const isAdmin = Boolean(telegramUser?.id && adminId && String(telegramUser.id) === adminId);
  const state = { raffles: [], adminRaffles: [], loaded: false, loading: false, joining: new Set(), photo: '', toastTimer: 0, animatedResults: new Set() };
  const status = $('#status');

  function escapeHtml(value) {
    return String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  }

  function safePhoto(value) {
    const source = String(value || '');
    return source.startsWith('data:image/') || (source.startsWith('https://') && !/[\s"'<>]/.test(source)) ? source : '';
  }

  function giftGlyph(type) {
    const accent = type === 'star' ? 'spark' : 'gift';
    return `<svg class="${accent}-symbol" viewBox="0 0 96 96" aria-hidden="true"><path d="M18 42h60v39H18zM12 30h72v16H12zM48 30v51M48 30H30c-9 0-13-5-13-11 0-5 4-9 9-9 12 0 22 20 22 20Zm0 0h18c9 0 13-5 13-11 0-5-4-9-9-9-12 0-22 20-22 20Z"/><path class="symbol-detail" d="M25 51h46M25 58h46"/></svg>`;
  }

  function activeRaffle(raffle, now = Date.now()) {
    const deadline = raffle.deadline ? Date.parse(raffle.deadline) : 0;
    return !raffle.winner && !raffle.completedAt && !raffle.issued && (!deadline || deadline > now);
  }

  function showToast(message) {
    const toast = $('#toast');
    toast.textContent = message;
    toast.classList.add('show');
    clearTimeout(state.toastTimer);
    state.toastTimer = setTimeout(() => toast.classList.remove('show'), 2800);
  }

  async function request(url, options = {}) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 9000);
    try {
      const response = await fetch(url, { cache: 'no-store', ...options, signal: controller.signal });
      let payload = {};
      try { payload = await response.json(); } catch {}
      if (!response.ok) throw new Error(payload.error || `Ошибка сервера (${response.status})`);
      return payload;
    } finally {
      clearTimeout(timeout);
    }
  }

  function setStatus(message, kind = '') {
    status.dataset.kind = kind;
    status.innerHTML = kind === 'loading'
      ? `<span class="loader"></span><span>${escapeHtml(message)}</span>`
      : escapeHtml(message);
    status.hidden = false;
  }

  function hideStatus() {
    status.hidden = true;
    status.textContent = '';
  }

  function timeRemaining(deadline) {
    if (!deadline) return 'Без срока окончания';
    const left = Math.max(0, Date.parse(deadline) - Date.now());
    if (!left) return 'Финал скоро';
    const minutes = Math.ceil(left / 60000);
    if (minutes < 60) return `Финал через ${minutes} мин.`;
    const hours = Math.floor(minutes / 60);
    const rest = minutes % 60;
    if (hours < 24) return rest ? `Финал через ${hours} ч ${rest} мин.` : `Финал через ${hours} ч`;
    const days = Math.floor(hours / 24);
    return `Финал через ${days} дн.`;
  }

  function raffleMarkup(raffle, index) {
    const id = escapeHtml(raffle.id);
    const photo = safePhoto(raffle.photo);
    const people = Array.isArray(raffle.participants) ? raffle.participants : [];
    const joined = Boolean(telegramUser?.id && people.some(person => String(person.id) === String(telegramUser.id)));
    const busy = state.joining.has(String(raffle.id));
    const buttonText = busy ? 'Регистрируем…' : joined ? 'Вы участвуете' : 'Участвовать';
    const buttonContent = busy ? '<span class="button-loader" aria-hidden="true"></span>' : '';
    return `<article class="raffle-card" style="animation-delay:${Math.min(index, 6) * 35}ms">
      <div class="raffle-art"><span class="live-label"><i></i>Идёт розыгрыш</span>${photo ? `<img src="${escapeHtml(photo)}" alt="${escapeHtml(raffle.name)}">` : `<span class="gift-fallback" aria-hidden="true">${giftGlyph(raffle.type)}</span>`}</div>
      <div class="raffle-body"><div class="raffle-kicker">BABY GIFT · ПОДАРОК</div><h3>${escapeHtml(raffle.name || 'Подарок')}</h3><div class="raffle-note">${escapeHtml(raffle.note || 'Подарок от организатора')}</div>
      <div class="raffle-meta"><span><b>${people.length}</b> участников</span><span>${escapeHtml(timeRemaining(raffle.deadline))}</span></div>
      <button type="button" class="join-button" data-join="${id}" ${joined || busy ? 'disabled' : ''} aria-label="${joined ? 'Вы уже участвуете' : 'Участвовать в розыгрыше'}">${buttonContent}${buttonText}</button></div>
    </article>`;
  }

  function resultMarkup(raffle) {
    const winner = raffle.winner;
    const id = escapeHtml(raffle.id);
    const photo = safePhoto(raffle.photo);
    const participants = Array.isArray(raffle.participants) ? raffle.participants : [];
    const winnerAvatar = safePhoto(winner?.avatarUrl);
    const avatar = winnerAvatar ? `<img class="winner-avatar" src="${escapeHtml(winnerAvatar)}" alt="">` : `<span class="winner-avatar winner-initial">${escapeHtml((winner?.name || 'П').slice(0, 1))}</span>`;
    const prize = photo ? `<img class="result-prize" src="${escapeHtml(photo)}" alt="">` : `<span class="result-prize-fallback">${giftGlyph(raffle.type)}</span>`;
    if (!winner) return `<article class="result-card result-empty">${prize}<div class="result-copy"><span class="section-label">РОЗЫГРЫШ ЗАВЕРШЁН</span><strong>${escapeHtml(raffle.name || 'Подарок')}</strong><small>Участников не было</small></div></article>`;
    return `<article class="result-card" data-result="${id}">
      <div class="result-prize-wrap">${prize}</div>
      <div class="result-copy"><span class="section-label">ПОБЕДИТЕЛЬ</span><strong>${escapeHtml(raffle.name || 'Подарок')}</strong><small>${escapeHtml(winner.name || 'Пользователь Telegram')} · ${Number(winner.tickets) || 1} бил.</small>
      <div class="roulette-window" data-roulette="${id}" aria-label="Рулетка участников"><div class="roulette-track"></div></div></div>
      ${avatar}</article>`;
  }

  function animateNewResults(results) {
    results.forEach(raffle => {
      if (!raffle.winner || !Array.isArray(raffle.participants) || !raffle.participants.length) return;
      const key = `baby-gift-result-${raffle.id}`;
      if (state.animatedResults.has(key)) return;
      const windowEl = document.querySelector(`[data-roulette="${CSS.escape(String(raffle.id))}"]`);
      const track = windowEl?.querySelector('.roulette-track');
      if (!track) return;
      const winnerId = String(raffle.winner.id);
      try {
        if (sessionStorage.getItem(key)) {
          const src = safePhoto(raffle.winner.avatarUrl);
          track.innerHTML = src ? `<img src="${escapeHtml(src)}" alt="">` : `<span>${escapeHtml((raffle.winner.name || 'П').slice(0, 1))}</span>`;
          windowEl.classList.add('spinning');
          state.animatedResults.add(key);
          return;
        }
      } catch {}
      const pool = [...raffle.participants];
      const sequence = Array.from({ length: 28 }, (_, i) => pool[(i * 7 + Math.floor(Math.random() * pool.length)) % pool.length]);
      sequence.push(raffle.participants.find(person => String(person.id) === winnerId) || raffle.winner);
      track.innerHTML = sequence.map(person => {
        const src = safePhoto(person.avatarUrl);
        const initial = escapeHtml((person.name || 'П').slice(0, 1));
        return src ? `<img src="${escapeHtml(src)}" alt="">` : `<span>${initial}</span>`;
      }).join('');
      const winnerIndex = sequence.length - 1;
      track.style.transition = 'none';
      track.style.transform = 'translateX(0)';
      windowEl.classList.add('spinning');
      requestAnimationFrame(() => {
        const style = getComputedStyle(track);
        const slot = (track.firstElementChild?.getBoundingClientRect().width || 34) + (parseFloat(style.columnGap || style.gap) || 8);
        const center = (windowEl.clientWidth - slot) / 2;
        track.style.transition = 'transform 4.2s cubic-bezier(.08,.72,.08,1)';
        track.style.transform = `translateX(${center - winnerIndex * slot}px)`;
        setTimeout(() => windowEl.classList.remove('spinning'), 4300);
      });
      state.animatedResults.add(key);
      try { sessionStorage.setItem(key, '1'); } catch {}
    });
  }

  function render() {
    const open = state.raffles.filter(item => activeRaffle(item));
    const completed = state.raffles.filter(item => item.winner || item.status === 'ended_empty' || item.completedAt);
    $('#raffleCount').textContent = String(open.length);
    $('#raffles').innerHTML = open.map(raffleMarkup).join('');
    $('#resultsSection').hidden = !completed.length;
    $('#results').innerHTML = completed.map(resultMarkup).join('');
    animateNewResults(completed);
    if (open.length) hideStatus();
    else if (state.loaded) setStatus('Новых розыгрышей пока нет. Загляни чуть позже.', 'empty');
    if (isAdmin) renderAdminRaffles();
  }

  async function loadRaffles({ initial = false } = {}) {
    if (!initData || state.loading || document.visibilityState === 'hidden') return;
    state.loading = true;
    if (initial && !state.loaded) setStatus('Загружаем розыгрыши…', 'loading');
    try {
      const payload = await request('/api/raffles/list', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData })
      });
      state.raffles = Array.isArray(payload.raffles) ? payload.raffles : [];
      state.adminRaffles = Array.isArray(payload.adminRaffles) ? payload.adminRaffles : state.adminRaffles;
      state.loaded = true;
      render();
    } catch (error) {
      console.error('Не удалось синхронизировать розыгрыши:', error);
      if (!state.loaded) setStatus('Не удалось загрузить список. Проверь интернет и открой экран ещё раз.', 'error');
    } finally {
      state.loading = false;
    }
  }

  async function joinRaffle(id, button) {
    if (!initData) return showToast('Открой Mini App через Telegram, чтобы участвовать.');
    if (state.joining.has(String(id))) return;
    const raffle = state.raffles.find(item => String(item.id) === String(id));
    if (!raffle || !activeRaffle(raffle)) {
      await loadRaffles();
      return showToast('Время участия завершилось. Список обновлён.');
    }
    if (raffle.participants?.some(person => String(person.id) === String(telegramUser?.id))) return;
    state.joining.add(String(id));
    button.disabled = true;
    button.innerHTML = '<span class="button-loader" aria-hidden="true"></span>Регистрируем…';
    try {
      const payload = await request('/api/raffles/join', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData, raffleId: String(id) })
      });
      const updated = payload.raffle;
      if (updated) state.raffles = state.raffles.map(item => String(item.id) === String(id) ? updated : item);
      state.joining.delete(String(id));
      render();
      showToast('Готово — ты участвуешь в розыгрыше!');
    } catch (error) {
      if (/уже участвуешь/i.test(error.message)) {
        await loadRaffles();
        showToast('Ты уже участвуешь в этом розыгрыше.');
      } else {
        button.disabled = false;
        button.textContent = 'Попробовать ещё раз';
        showToast(error.message || 'Не удалось зарегистрировать участие.');
      }
    } finally {
      state.joining.delete(String(id));
      if (button.isConnected) render();
    }
  }

  function renderAdminRaffles() {
    const all = state.adminRaffles;
    const list = all.filter(activeRaffle);
    const awaiting = all.filter(item => item.winner && !item.issued);
    const issued = all.filter(item => item.winner && item.issued);
    $('#adminCount').textContent = String(list.length);
    $('#awaitingCount').textContent = String(awaiting.length);
    $('#issuedCount').textContent = String(issued.length);
    const raffleItem = item => {
      const photo = safePhoto(item.photo);
      const art = photo ? `<img src="${escapeHtml(photo)}" alt="">` : `<span class="gift-fallback" aria-hidden="true">${giftGlyph(item.type)}</span>`;
      const winner = item.winner ? `<small class="admin-winner">Победитель: ${escapeHtml(item.winner.name)} · ID ${escapeHtml(item.winner.id)}</small>` : '';
      const deliveryButton = item.winner && !item.issued ? `<button type="button" class="issue-button" data-issue="${escapeHtml(item.id)}">Приз выдан</button>` : '';
      const reopenButton = item.winner && item.issued ? `<button type="button" class="reopen-button" data-reopen="${escapeHtml(item.id)}">Отменить выдачу</button>` : '';
      return `<article class="admin-raffle">${art}<div class="admin-raffle-copy"><strong>${escapeHtml(item.name)}</strong><small>${(item.participants || []).length} участников · ${escapeHtml(item.completedAt ? 'Розыгрыш завершён' : timeRemaining(item.deadline))}</small>${winner}</div><div class="admin-raffle-actions">${deliveryButton}${reopenButton}<button type="button" class="delete-button" data-delete="${escapeHtml(item.id)}">Удалить</button></div></article>`;
    };
    $('#adminRaffles').innerHTML = list.map(raffleItem).join('') || '<div class="status-card" data-kind="empty">Нет активных розыгрышей.</div>';
    $('#awaitingRaffles').innerHTML = awaiting.map(raffleItem).join('') || '<div class="status-card" data-kind="empty">Пока нет призов, ожидающих выдачи.</div>';
    $('#issuedRaffles').innerHTML = issued.map(raffleItem).join('') || '<div class="status-card" data-kind="empty">Выданных призов пока нет.</div>';
  }

  function profile() {
    if (!telegramUser) return;
    const name = [telegramUser.first_name, telegramUser.last_name].filter(Boolean).join(' ') || 'Пользователь Telegram';
    $('#profileName').textContent = name;
    $('#profileTag').textContent = telegramUser.username ? `@${telegramUser.username}` : `ID ${telegramUser.id}`;
    $('#profileAvatar').textContent = (telegramUser.first_name || 'B').slice(0, 1).toUpperCase();
    if (telegramUser.photo_url) $('#profileAvatar').style.backgroundImage = `url("${telegramUser.photo_url.replace(/["\\]/g, '')}")`;
  }

  function initAdmin() {
    if (!isAdmin) return;
    const section = $('#organizer');
    section.hidden = false;
    $('#adminNav').hidden = false;
    $('#adminNav').addEventListener('click', () => section.scrollIntoView({ behavior: 'smooth', block: 'start' }));
    document.querySelectorAll('.admin-tab').forEach(button => button.addEventListener('click', () => {
      document.querySelectorAll('.admin-tab').forEach(tab => tab.classList.toggle('active', tab === button));
      document.querySelectorAll('.admin-panel').forEach(panel => panel.classList.toggle('active', panel.id === `panel-${button.dataset.panel}`));
    }));

    $('#prizePhoto').addEventListener('change', event => {
      const file = event.target.files?.[0];
      if (!file) return;
      if (file.size > 1_800_000) {
        event.target.value = '';
        showToast('Изображение должно быть меньше 1.8 МБ.');
        return;
      }
      const reader = new FileReader();
      reader.onload = () => {
        state.photo = String(reader.result || '');
        $('#photoPreview').src = state.photo;
        $('#photoPreview').hidden = false;
      };
      reader.readAsDataURL(file);
    });

    $('#createForm').addEventListener('submit', async event => {
      event.preventDefault();
      const minutes = Number($('#duration').value);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 43200) return showToast('Укажи длительность от 1 до 43 200 минут.');
      const button = $('#createButton');
      button.disabled = true;
      button.textContent = 'Создаём…';
      const raffle = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: $('#prizeName').value.trim(), type: $('#prizeType').value, note: 'Подарок от организатора',
        photo: state.photo, deadline: new Date(Date.now() + minutes * 60000).toISOString(), durationMinutes: minutes,
        resultStyle: 'avatars', participants: []
      };
      try {
        await request('/api/admin/raffles', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ initData, raffle })
        });
        $('#createForm').reset();
        $('#duration').value = '30';
        $('#photoPreview').hidden = true;
        state.photo = '';
        await loadRaffles();
        showToast('Розыгрыш опубликован в приложении.');
      } catch (error) {
        showToast(error.message || 'Не удалось создать розыгрыш.');
      } finally {
        button.disabled = false;
        button.textContent = 'Создать розыгрыш';
      }
    });

    const handleAdminRaffleAction = async event => {
      const issue = event.target.closest('[data-issue]');
      const reopen = event.target.closest('[data-reopen]');
      const button = event.target.closest('[data-delete]');
      if (issue || reopen) {
        const actionButton = issue || reopen;
        actionButton.disabled = true;
        try {
          const payload = await request('/api/admin/raffles/issue', {
            method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ initData, raffleId: (issue || reopen).dataset[issue ? 'issue' : 'reopen'], action: issue ? 'issue' : 'reopen' })
          });
          state.adminRaffles = state.adminRaffles.map(item => String(item.id) === String(payload.raffle.id) ? payload.raffle : item);
          renderAdminRaffles();
          showToast(issue ? 'Приз отмечен как выданный.' : 'Приз снова ожидает выдачи.');
        } catch (error) {
          actionButton.disabled = false;
          showToast(error.message || 'Не удалось обновить выдачу.');
        }
        return;
      }
      if (!button) return;
      const id = button.dataset.delete;
      if (!window.confirm('Удалить этот розыгрыш у всех пользователей?')) return;
      button.disabled = true;
      try {
        await request(`/api/admin/raffles?id=${encodeURIComponent(id)}&initData=${encodeURIComponent(initData)}`, { method: 'DELETE' });
        state.raffles = state.raffles.filter(item => String(item.id) !== String(id));
        state.adminRaffles = state.adminRaffles.filter(item => String(item.id) !== String(id));
        render();
        showToast('Розыгрыш удалён.');
      } catch (error) {
        button.disabled = false;
        showToast(error.message || 'Не удалось удалить розыгрыш.');
      }
    };
    ['#adminRaffles', '#awaitingRaffles', '#issuedRaffles'].forEach(selector => $(selector).addEventListener('click', handleAdminRaffleAction));
  }

  $('#raffles').addEventListener('click', event => {
    const button = event.target.closest('[data-join]');
    if (button && !button.disabled) joinRaffle(button.dataset.join, button);
  });

  profile();
  initAdmin();
  if (!initData) {
    setStatus('Открой приложение из Telegram, чтобы увидеть розыгрыши и участвовать.', 'empty');
    $('#raffleCount').textContent = '—';
  } else {
    loadRaffles({ initial: true });
    window.setInterval(() => loadRaffles(), 10000);
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') loadRaffles();
    });
  }
})();
