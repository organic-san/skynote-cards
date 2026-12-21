// 左側選單、右下的按鈕（隨手記或動作選單）、以及卡片還剩多久鎖定。

(function () {
  var drawer = document.getElementById('drawer');
  var scrim = document.getElementById('scrim');
  var menubtn = document.getElementById('menubtn');

  function setDrawer(open) {
    if (!drawer) return;
    drawer.classList.toggle('open', open);
    if (scrim) scrim.hidden = !open;
    if (menubtn) menubtn.setAttribute('aria-expanded', String(open));
  }

  if (menubtn) menubtn.addEventListener('click', function () { setDrawer(true); });
  if (scrim) scrim.addEventListener('click', function () { setDrawer(false); });
  var drawerclose = document.getElementById('drawerclose');
  if (drawerclose) drawerclose.addEventListener('click', function () { setDrawer(false); });

  // 右下的按鈕在卡片頁是動作選單，在其他地方是隨手記——
  // 兩者的開關方式一樣，所以共用同一個 id。
  var fab = document.getElementById('fab');
  var fabmenu = document.getElementById('fabmenu');

  function setMenu(open) {
    if (!fabmenu) return;
    fabmenu.hidden = !open;
    if (fab) fab.setAttribute('aria-expanded', String(open));
    if (open) {
      var first = fabmenu.querySelector('input, textarea');
      if (first) first.focus();
    }
  }

  if (fab) {
    fab.addEventListener('click', function (ev) {
      ev.stopPropagation();
      setMenu(fabmenu.hidden);
    });
  }
  document.addEventListener('click', function (ev) {
    if (fabmenu && !fabmenu.hidden && !fabmenu.contains(ev.target)) setMenu(false);
  });

  // 隨手記的標籤欄按 Enter 是「記為碎片」。不攔的話，瀏覽器的隱式送出會按下
  // 這張表單的第一顆送出鍵——「展開」在標題那一排，文件順序排在前面。
  // 選字中的 Enter 是在確認輸入法的字，不送出。
  var quicksubmit = document.getElementById('quicksubmit');
  var quicktags = quicksubmit && quicksubmit.form.querySelector('input[name=tags]');
  if (quicktags) {
    quicktags.addEventListener('keydown', function (ev) {
      if (ev.key !== 'Enter' || ev.isComposing || ev.keyCode === 229) return;
      ev.preventDefault();
      quicksubmit.click();
    });
  }

  // 環境面板（popover）開著時，Esc 只關它——瀏覽器自己會關，側欄與選單留著。
  // 事件送到這裡的時候它還開著：瀏覽器在事件跑完之後才關。
  var envpanel = document.getElementById('envpanel');
  function panelOpen() {
    try {
      return !!envpanel && envpanel.matches(':popover-open');
    } catch (e) {
      return false; // 不認得 :popover-open 的瀏覽器也打不開它。
    }
  }

  document.addEventListener('keydown', function (ev) {
    if (ev.key !== 'Escape' || panelOpen()) return;
    setDrawer(false);
    setMenu(false);
  });

  // ------------------------------------------------------------ 日期
  //
  // U4：資料一律 UTC，渲染時區以用戶端為主。
  // 伺服器給的是 <time datetime="…Z"> 加一段保底文字；這裡依瀏覽器所在的時區
  // 重算。沒有這段腳本頁面照樣讀得懂，只是可能差一天——漸進增強，不是依賴。
  //
  // 「今天 / 昨天」是體感詞，而體感是本地的：用 UTC 算，
  // 台北時間早上八點以前寫的卡片會標成昨天。那不是誤差，是錯的。

  function pad(n) { return (n < 10 ? '0' : '') + n; }
  function midnight(d) { return new Date(d.getFullYear(), d.getMonth(), d.getDate()); }

  // 只有今天與昨天有體感差異，值得換成相對說法；再遠一律回到日期。
  function relDate(d, now) {
    var days = Math.round((midnight(now) - midnight(d)) / 86400000);
    if (days === 0) return '今天';
    if (days === 1) return '昨天';
    var md = pad(d.getMonth() + 1) + '-' + pad(d.getDate());
    return d.getFullYear() === now.getFullYear() ? md : d.getFullYear() + '-' + md;
  }

  // 時刻。「今天」只說了是哪一天，而同一天裡寫了幾張卡的先後才是有意義的資訊——
  // 相對說法把它弄丟了，所以補回來放在日期底下。
  function clock(d) { return pad(d.getHours()) + ':' + pad(d.getMinutes()); }

  // D.5：反芻期還剩多久。伺服器算過一次（present.ts 的 remainText），
  // 這裡再算一次是因為頁面可能開著好幾個小時——但只算這一次，不做倒數跳動：
  // 卡片頁是拿來讀的（U12）。秒級的倒數只在編輯頁。
  function remain(d, now) {
    var mins = Math.floor((d - now) / 60000);
    if (mins < 1) return '快結束了';
    if (mins < 60) return mins + ' 分鐘';
    return Math.floor(mins / 60) + ' 小時';
  }

  // 卡片詳細頁一律顯示絕對日期與時間，不套相對說法。
  function absDate(d) {
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate()) +
      ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  Array.prototype.forEach.call(document.querySelectorAll('time[datetime]'), function (el) {
    var d = new Date(el.getAttribute('datetime'));
    if (isNaN(d.getTime())) return;
    el.textContent = el.hasAttribute('data-remain')
      ? remain(d, new Date())
      : el.hasAttribute('data-rel') ? relDate(d, new Date()) : absDate(d);
    el.title = d.toLocaleString();
    // 時刻永遠緊接在日期後面（列表與引用串都是這個排法），所以找相鄰的那一格
    // 就夠了——不必再往上找整列，也就不必替每一種列各認一次容器。
    var slot = el.nextElementSibling;
    if (slot && slot.classList.contains('clock')) slot.textContent = clock(d);
  });

  // ------------------------------------------------------------ 引用串的收合
  //
  // 引用串攤平成一維之後，收合不再由 <details> 代勞：收起一列，底下所有
  // 把它列為祖先的列就一起消失。祖先寫在 data-anc 上，所以這只是一次集合
  // 判斷，不必再走一次樹，也不管那些列在文件裡排的是正序還是反序。
  //
  // 代價：沒有 JS 就展不開（仍看得到伺服器給的預設深度）。
  //
  // .threadtoggleall 是同一套機制的總開關：每個 .thread 交出一個 controller，
  // 總開關只是對所有 controller 廣播。它的文字報的是「按下去會發生什麼」，
  // 所以只要還有任何一支是收的，它就說「全部展開」。

  var toggleAllBtn = document.querySelector('.threadtoggleall');
  var threadControllers = [];

  Array.prototype.forEach.call(document.querySelectorAll('.thread'), function (thread) {
    var rows = Array.prototype.slice.call(thread.querySelectorAll('.node'));
    var toggles = Array.prototype.slice.call(thread.querySelectorAll('.nodetoggle'));
    var folded = {};

    var apply = function () {
      rows.forEach(function (row) {
        var anc = (row.getAttribute('data-anc') || '').split(' ');
        row.classList.toggle('off', anc.some(function (k) { return k && folded[k]; }));
      });
    };

    toggles.forEach(function (btn) {
      var key = btn.getAttribute('data-toggle');
      // 初始狀態以伺服器印出來的為準，兩邊才不會各說各話。
      if (btn.getAttribute('aria-expanded') === 'false') folded[key] = true;
      btn.addEventListener('click', function () {
        if (folded[key]) delete folded[key]; else folded[key] = true;
        btn.setAttribute('aria-expanded', folded[key] ? 'false' : 'true');
        apply();
        syncToggleAll();
      });
    });

    apply();

    threadControllers.push({
      setAll: function (expanded) {
        toggles.forEach(function (btn) {
          var key = btn.getAttribute('data-toggle');
          if (expanded) {
            delete folded[key];
            btn.setAttribute('aria-expanded', 'true');
          } else {
            folded[key] = true;
            btn.setAttribute('aria-expanded', 'false');
          }
        });
        apply();
      },
      hasCollapsed: function () {
        return toggles.some(function (btn) {
          return btn.getAttribute('aria-expanded') === 'false';
        });
      },
    });
  });

  function syncToggleAll() {
    if (!toggleAllBtn) return;
    var anyCollapsed = threadControllers.some(function (ctrl) {
      return ctrl.hasCollapsed();
    });
    toggleAllBtn.textContent = anyCollapsed ? '全部展開' : '全部收合';
    toggleAllBtn.setAttribute('aria-expanded', anyCollapsed ? 'false' : 'true');
  }

  // 「串裡有沒有可展開的節點」由伺服器判斷（routes 的 has_toggles）：
  // 沒有的話按鈕根本不會印出來，這裡也就找不到它。前端不再算第二次——
  // 兩邊各算一次同一件事，模板一改就會分岔，而且無 JS 時只有伺服器那次算數。
  if (toggleAllBtn) {
    syncToggleAll();
    toggleAllBtn.addEventListener('click', function () {
      var shouldExpand = threadControllers.some(function (ctrl) {
        return ctrl.hasCollapsed();
      });
      threadControllers.forEach(function (ctrl) {
        ctrl.setAll(shouldExpand);
      });
      syncToggleAll();
    });
  }

})();
