window.__ModuleLoader__.load({
  id: "reasoning-context-trim",
  factory: function (require) {
    var module = { exports: {} };
    var exports = module.exports;

    var ReactMod = require("react");
    var React = ReactMod.default || ReactMod;
    var h = React.createElement;

    var API = "/reasoning-trim/api";

    var S = {
      wrap: { padding: "4px 0" },
      head: { display: "flex", alignItems: "center", gap: 10, marginBottom: 14 },
      title: { fontSize: 15, fontWeight: 600 },
      badge: function (on) {
        return {
          fontSize: 12,
          padding: "2px 8px",
          borderRadius: 10,
          border: "1px solid " + (on ? "rgba(70,200,120,.5)" : "rgba(160,160,170,.45)"),
          color: on ? "#4fc98a" : "#a8a8b0",
          background: on ? "rgba(70,200,120,.10)" : "rgba(160,160,170,.10)",
        };
      },
      card: {
        border: "1px solid rgba(255,255,255,.10)",
        borderRadius: 10,
        padding: "12px 14px",
        marginBottom: 10,
        background: "rgba(255,255,255,.03)",
      },
      cardHead: { display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 },
      cardTitle: { fontSize: 13.5, fontWeight: 600 },
      row: { display: "flex", justifyContent: "space-between", alignItems: "baseline", padding: "3px 0", fontSize: 13 },
      k: { opacity: 0.6 },
      btn: function (kind) {
        var base = {
          fontSize: 12.5,
          padding: "5px 12px",
          borderRadius: 8,
          cursor: "pointer",
          border: "1px solid rgba(255,255,255,.16)",
          background: "rgba(255,255,255,.06)",
          color: "inherit",
          fontFamily: "inherit",
        };
        if (kind === "primary") {
          base.background = "rgba(80,160,255,.18)";
          base.border = "1px solid rgba(80,160,255,.45)";
          base.color = "#8cc4ff";
        } else if (kind === "busy") {
          base.opacity = 0.5;
          base.cursor = "default";
        }
        return base;
      },
      mono: {
        fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, monospace",
        fontSize: 11.5,
        lineHeight: 1.55,
        whiteSpace: "pre-wrap",
        wordBreak: "break-all",
        maxHeight: 220,
        overflowY: "auto",
        margin: 0,
        padding: 10,
        borderRadius: 8,
        background: "rgba(0,0,0,.28)",
        color: "#c8d3e0",
      },
      err: { color: "#e06c6c", fontSize: 13 },
      muted: { opacity: 0.55, fontSize: 12 },
      hint: { opacity: 0.45, fontSize: 11.5, marginTop: 6 },
      note: { color: "#8cc4ff", fontSize: 12, marginTop: 4 },
      chip: function (on) {
        return {
          fontSize: 12,
          padding: "3px 10px",
          borderRadius: 8,
          cursor: "pointer",
          border: "1px solid " + (on ? "rgba(80,160,255,.5)" : "rgba(255,255,255,.16)"),
          background: on ? "rgba(80,160,255,.18)" : "rgba(255,255,255,.05)",
          color: on ? "#8cc4ff" : "inherit",
          fontFamily: "inherit",
        };
      },
      input: {
        width: 96,
        fontSize: 12.5,
        padding: "4px 8px",
        borderRadius: 8,
        border: "1px solid rgba(255,255,255,.16)",
        background: "rgba(0,0,0,.25)",
        color: "inherit",
        fontFamily: "inherit",
      },
      sessionRow: {
        display: "flex",
        alignItems: "center",
        gap: 8,
        fontSize: 12,
        padding: "3px 0",
        cursor: "pointer",
      },
    };

    function fmt(n) {
      if (n === undefined || n === null) return "—";
      if (n >= 1000000) return (n / 1000000).toFixed(2) + "M";
      if (n >= 1000) return (n / 1000).toFixed(1) + "k";
      return String(n);
    }

    function Line(props) {
      return h("div", { style: S.row }, h("span", { style: S.k }, props.k), h("span", null, props.v));
    }

    /* 【2026-12-12】水位条：一眼看出「现在到哪了」「下次在哪动刀」。
       用户原话：「加上每个窗口的当前水位，还有下一次裁剪的水位，这样就一目了然」。
       画法：一条灰底，蓝色填充到 curPct，橙色竖线标 triggerPct。
       curPct 超过 triggerPct 时填充变橙色，表示「下一次请求就会动刀」。 */
    function WaterBar(props) {
      var cur = props.curPct;
      var trig = props.trigPct;
      if (cur == null && trig == null) return null;
      var over = cur != null && trig != null && cur >= trig;
      var W = 100;
      var curW = cur == null ? 0 : Math.min(1, Math.max(0, cur)) * W;
      var trigW = trig == null ? null : Math.min(1, Math.max(0, trig)) * W;
      return h(
        "div",
        { style: { position: "relative", height: 6, borderRadius: 3, background: "rgba(255,255,255,.10)", margin: "7px 0 3px", overflow: "hidden" } },
        h("div", {
          style: {
            position: "absolute", left: 0, top: 0, bottom: 0, width: curW + "%",
            background: over ? "rgba(255,150,60,.85)" : "rgba(80,160,255,.75)",
            borderRadius: 3, transition: "width .25s ease",
          },
        }),
        trigW != null
          ? h("div", {
              style: {
                position: "absolute", left: "calc(" + trigW + "% - 1px)", top: -1, bottom: -1, width: 2,
                background: "rgba(255,190,90,.95)",
              },
            })
          : null
      );
    }

    // 【2026-12-10】日志按会话过滤。
    // 裁剪日志里每条形如「[2026-12-10T07:43:31.975Z] [摘要] session=session-xxx ...」，
    // 也有不带 session= 的（启动信息、预热跳过等），那些归为「全局」行，只看本会话时也保留，
    // 否则一开过滤就连「已从磁盘恢复 N 条摘要」这种关键行都看不见了。
    function filterLog(lines, sessionKey) {
      if (!lines || !lines.length) return [];
      if (!sessionKey) return lines;
      return lines.filter(function (l) {
        if (!l) return false;
        var m = l.match(/session=(\S+)/);
        if (!m) return true;
        return m[1] === sessionKey;
      });
    }

    // 【2026-12-11】日志里的会话 ID 后面补上侧栏中文名称。
    // 用户原话：「第二个任务顺带把后面日志里面的回话 ID 也加上前面的中文名称」。
    // 只看 ID 前缀（8 位）根本分不清是哪个会话，日志等于没法读。
    function shortSid(key) {
      return String(key || "").replace(/^session-/, "").slice(0, 8);
    }

    // 会话 key → 中文标题（来自 trim.allSessions，index.js 已用 readSessionTitle 解析）
    function titleMapOf(trim) {
      var m = {};
      ((trim && trim.allSessions) || []).forEach(function (s) {
        if (s && s.key && s.title) m[s.key] = s.title;
      });
      return m;
    }

    function nameOf(tm, key) {
      var t = tm && tm[key];
      return t ? t : "(无标题) " + shortSid(key);
    }

    // 把一行日志里所有 session=session-xxx 补上（中文名），
    // 同时把 UTC 时间戳转成本地时间——用户原话：「这个时间有问题，产生的时间对得上吗？」
    //
    // 根因：后端 log() 写的是 new Date().toISOString()，永远是 UTC（带 Z 后缀）。
    // 本机在东八区，所以日志里 13:53Z 实际是 21:53，用户看日志会对不上自己做的事。
    // 后端不改：日志文件保持 UTC 有它的道理（跨时区可读、不含歧义），
    // 只在展示这里本地化。
    function decorateLog(lines, tm) {
      if (!lines || !lines.length) return [];
      return lines.map(function (l) {
        if (!l) return l;
        var s = String(l);
        // 只替换行首那个 [....Z]，正文里出现的时间戳不动
        s = s.replace(/^\[(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2}:\d{2})(?:\.(\d+))?Z\]/, function (all, d, t, ms) {
          var local = new Date(all.slice(1, -1)).toLocaleString("zh-CN", {
            hour12: false,
            year: "numeric", month: "2-digit", day: "2-digit",
            hour: "2-digit", minute: "2-digit", second: "2-digit",
          });
          return "[" + local + "]";
        });
        return s.replace(/session=(session-[0-9a-zA-Z-]+)/g, function (all, id) {
          var t2 = tm && tm[id];
          return t2 ? "session=" + id + "（" + t2 + "）" : all;
        });
      });
    }

    /* ---------- 表单行组件 ----------
     * 【2026-12-10】必须定义在模块级，不能放进 Panel 内部。
     * 原因：Panel 内部定义 → 每次 render 都是新的函数引用 → React 认为
     * element type 变了 → 卸载重建整个子树 → 输入框失焦、光标跳走。
     * 而面板每 3 秒轮询一次 state，等于每 3 秒抢一次焦点，根本没法输入。
     * 所以这三个组件挪到外面，scope 通过 props 传进来。
     */

    // 数字输入行：标签 + 输入框 + 单位 + 说明
    function NumRow(o) {
      /* 【2026-12-12】加 disabled 支持。
         用途：「正文保留」这个轮数只在「老正文」勾选时才有意义——
         index.js 里 keepText 的唯一消费者是 `if (opt.deepTrim && !keepText)`，
         deepTrim=false 时它整条路径都不走。与其留一个调了没反应的输入框，
         不如把它置灰并说明原因。用户原话：「这个还有用吗，后面这个关闭了，是不是就关闭了？」 */
      var dis = o.disabled === true
      return h(
        "div",
        { style: { marginTop: o.first ? 10 : 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap", opacity: dis ? 0.42 : 1 } },
        h("span", { style: S.k }, o.label),
        h("input", {
          style: S.input,
          type: "number",
          min: o.min,
          max: o.max,
          step: o.step,
          key: "k-" + o.k + "-" + o.scope + (dis ? "-off" : ""),
          defaultValue: o.value,
          disabled: dis,
          onBlur: function (e) {
            var v = Number(e.target.value);
            var lo = o.min === undefined ? -Infinity : o.min;
            var hi = o.max === undefined ? Infinity : o.max;
            // 原来只校验下限，上限形同虚设（输入 999999 照样写进去）。
            // 单节字数这类有明确安全上限的项必须两边都挡。
            if (v >= lo && v <= hi && v !== o.value) o.onSet(v);
          },
        }),
        o.unit ? h("span", null, o.unit) : null,
        o.tip ? h("span", { style: { opacity: dis ? 0.7 : 0.45, fontSize: 11.5 } }, o.tip) : null
      );
    }

    // 百分比行：内部存 0~1，界面显示 0~100
    function PctRow(o) {
      var shown = Math.round((o.value != null ? o.value : o.dflt) * 100);
      return h(
        "div",
        { style: { marginTop: o.first ? 10 : 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
        h("span", { style: S.k }, o.label),
        h("input", {
          style: S.input,
          type: "number",
          min: Math.round(o.min * 100),
          max: Math.round(o.max * 100),
          step: o.step || 5,
          key: "k-" + o.k + "-" + o.scope,
          defaultValue: shown,
          onBlur: function (e) {
            var r = Number(e.target.value) / 100;
            if (r >= o.min && r <= o.max && r !== o.value) o.onSet(r);
          },
        }),
        h("span", null, "%"),
        o.tip ? h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, o.tip) : null
      );
    }

    // 勾选行
    function ChkRow(o) {
      return h(
        "div",
        { style: { marginTop: o.first ? 10 : 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
        h("input", {
          type: "checkbox",
          key: "k-" + o.k + "-" + o.scope,
          defaultChecked: o.checked,
          onChange: function (e) {
            o.onSet(!!e.target.checked);
          },
        }),
        h("span", { style: S.k }, o.label),
        o.tip ? h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, o.tip) : null
      );
    }

    function api(method, path, body) {
      return fetch(API + path, {
        method: method,
        headers: body ? { "content-type": "application/json" } : { accept: "application/json" },
        body: body ? JSON.stringify(body) : undefined,
      }).then(function (r) {
        if (!r.ok) throw new Error("HTTP " + r.status);
        return r.json();
      });
    }

    function Panel() {
      var ds = React.useState(null);
      var data = ds[0];
      var setData = ds[1];
      var es = React.useState(null);
      var err = es[0];
      var setErr = es[1];
      var bs = React.useState("");
      var busy = bs[0];
      var setBusy = bs[1];
      // 【2026-11-26】作用域：'' = 全局，其它 = 该会话的独立配置。
      var ss = React.useState("");
      var scope = ss[0];
      var setScope = ss[1];
      // 【2026-12-10】日志页选中的会话：点「会话进度」里的一行，切换看它的明细。
      // 空字符串 = 还没点过，渲染时回落到第一个会话。
      var ps = React.useState("");
      var pickedSession = ps[0];
      var setPickedSession = ps[1];
      // 【2026-12-10】日志过滤：'all' 看全部，'session' 只看当前选中会话的行。
      var lf = React.useState("all");
      var logFilter = lf[0];
      var setLogFilter = lf[1];
      // 【2026-12-10】顶层三个页签。用户定调：
      // 「顶层弄成 3 个选项：基础设置、高级设置还有日志，点进去主页是日志」。
      // 所以默认 tab = 'log'（进主页先看日志，不是先看一堆输入框）。
      var ts = React.useState("log");
      var tab = ts[0];
      var setTab = ts[1];

      function refresh() {
        return api("GET", "/state")
          .then(function (d) {
            setData(d);
            setErr(null);
          })
          .catch(function (e) {
            setErr(String((e && e.message) || e));
          });
      }

      React.useEffect(function () {
        var alive = true;
        function tick() {
          api("GET", "/state")
            .then(function (d) {
              if (!alive) return;
              setData(d);
              setErr(null);
            })
            .catch(function (e) {
              if (alive) setErr(String((e && e.message) || e));
            });
        }
        tick();
        var t = setInterval(tick, 3000);
        return function () {
          alive = false;
          clearInterval(t);
        };
      }, []);

      function toggle(target, on) {
        setBusy(target);
        api("POST", "/toggle", { target: target, on: on })
          .then(function (r) {
            if (r && r.state) setData(r.state);
            else return refresh();
          })
          .catch(function (e) {
            setErr(String((e && e.message) || e));
          })
          .then(function () {
            setBusy("");
          });
      }

      function trimNow() {
        setBusy("trim-now");
        api("POST", "/trim-now", {})
          .then(function () {
            return refresh();
          })
          .catch(function (e) {
            setErr(String((e && e.message) || e));
          })
          .then(function () {
            setBusy("");
          });
      }

      function setCfg(patch) {
        setBusy("config");
        api("POST", "/config", patch)
          .then(function (r) {
            if (r && r.state) setData(r.state);
            else return refresh();
          })
          .catch(function (e) {
            setErr(String((e && e.message) || e));
          })
          .then(function () {
            setBusy("");
          });
      }

      // 【2026-11-26】按作用域写配置：
      //   scope === ''          → 写全局 setCfg(patch)
      //   scope === sessionKey  → 写该会话的覆盖项（合并已有覆盖）
      function setScoped(patch) {
        if (!scope) {
          setCfg(patch);
          return;
        }
        var cur = (trim.sessionOverrides || {})[scope] || {};
        var next = Object.assign({}, cur, patch);
        setSessionCfg(scope, next);
      }

      // 当前作用域下的「生效配置」：会话有覆盖就用覆盖，否则回落到全局
      function scopedVal(key) {
        if (scope) {
          var o = (trim.sessionOverrides || {})[scope];
          if (o && o[key] !== undefined) return o[key];
        }
        return trim[key];
      }

      function setSessionCfg(sessionKey, sessionConfig) {
        setBusy("config");
        api("POST", "/config", { sessionKey: sessionKey, sessionConfig: sessionConfig })
          .then(function (r) {
            if (r && r.state) setData(r.state);
            else return refresh();
          })
          .catch(function (e) {
            setErr(String((e && e.message) || e));
          })
          .then(function () {
            setBusy("");
          });
      }

      if (err) {
        return h("div", { style: S.wrap }, h("div", { style: S.err }, "读取失败：" + err));
      }
      if (!data) {
        return h("div", { style: S.wrap }, h("div", { style: S.muted }, "加载中…"));
      }

      var trim = data.trim || {};
      var guard = data.guard || {};
      // 【2026-12-10】全局 lastRun 不再直接展示（改由各会话自己的 lastRun 驱动），
      // 但保留变量：没有会话记录时用它兜底，显示「最后一次清理」而不是空白。
      var last = trim.lastRun;
      var gs = guard.stats || {};

      /* ---------- 通用小部件 ---------- */
      // NumRow / PctRow / ChkRow 已提到模块级（见文件上半部分）。
      // 这里只负责把 scope 塞进 props，组件本身保持稳定引用。

      /* ---------- 作用域选择器（基础/高级都复用） ---------- */
      var scopeCard = (function () {
        var ov = trim.sessionOverrides || {};
        var ovCount = Object.keys(ov).length;
        // 只列「有压缩意义」的会话：>=500KB。例外：已设覆盖的即使变小也保留，
        // 否则用户没法在这里取消它。
        var MIN_LIST_KB = 500;
        var allS = (trim.allSessions || []).filter(function (s) {
          return ov[s.key] || (s.sizeKB || 0) >= MIN_LIST_KB;
        });
        var hiddenSmall = (trim.allSessions || []).length - allS.length;
        var statMap = {};
        (trim.sessions || []).forEach(function (s) { statMap[s.key] = s; });
        var cur = scope ? ov[scope] : null;
        var stat = scope ? statMap[scope] : null;

        function label(s) {
          var t = s.title || ("(无标题) " + s.key.replace(/^session-/, "").slice(0, 8));
          var mark = ov[s.key] ? "★ " : (s.registered ? "· " : "  ");
          var sz = s.sizeKB ? " [" + (s.sizeKB >= 1024 ? (s.sizeKB / 1024).toFixed(1) + "MB" : s.sizeKB + "KB") + "]" : "";
          return mark + t + sz;
        }

        var optEls = [h("option", { key: "__global", value: "" }, "◆ 全局设置（所有会话默认）")];
        var covered = allS.filter(function (s) { return ov[s.key]; });
        var regd = allS.filter(function (s) { return !ov[s.key] && s.registered; });
        var rest = allS.filter(function (s) { return !ov[s.key] && !s.registered; });
        if (covered.length) {
          optEls.push(h("option", { key: "__g0", value: "", disabled: true }, "── 已单独设置 ──"));
          covered.forEach(function (s) {
            optEls.push(h("option", { key: s.key, value: s.key }, label(s)));
          });
        }
        if (regd.length) {
          optEls.push(h("option", { key: "__g1", value: "", disabled: true }, "── 侧栏会话 ──"));
          regd.forEach(function (s) {
            optEls.push(h("option", { key: s.key, value: s.key }, label(s)));
          });
        }
        if (rest.length) {
          optEls.push(h("option", { key: "__g2", value: "", disabled: true }, "── 其他会话 ──"));
          rest.slice(0, 300).forEach(function (s) {
            optEls.push(h("option", { key: s.key, value: s.key }, label(s)));
          });
        }

        return h(
          "div",
          { style: { marginBottom: 10, padding: "8px 10px", borderRadius: 6,
                     background: scope ? "rgba(255,190,60,0.10)" : "transparent",
                     border: scope ? "1px solid rgba(255,190,60,0.35)" : "1px solid transparent" } },
          h("div", { style: { fontSize: 12, fontWeight: 600, marginBottom: 2 } }, "配置作用域"),
          h(
            "div",
            { style: { fontSize: 11.5, opacity: 0.5, marginBottom: 6 } },
            "选「全局」改的是所有会话的默认值；选某个会话则只改它自己。" +
              "已单独设置 " + ovCount + " 个，列出 " + allS.length + " 个会话" +
              (hiddenSmall > 0 ? "（已隐藏 " + hiddenSmall + " 个小于 500KB 的）" : "") + "。"
          ),
          h(
            "div",
            { style: { display: "flex", alignItems: "center", gap: 6, marginBottom: 6 } },
            h("select", {
              style: { flex: 1, fontSize: 11.5, padding: "3px 4px", maxWidth: 460 },
              value: scope || "",
              disabled: !!busy,
              onChange: function (e) { setScope(e.target.value || ""); }
            }, optEls)
          ),
          scope
            ? h(
                "div",
                { style: { fontSize: 11.5, opacity: 0.65, marginBottom: 4 } },
                stat
                  ? "该会话实测：" + fmt(stat.totalMessages) + " 条 · keepFrom " + fmt(stat.cleanedUpTo) +
                    " · 当前生效 " + fmt(stat.effectiveBudget) + " · 触发 " + fmt(stat.triggerAt)
                  : "该会话还没跑过裁剪，暂无实测数据（不影响设置）"
              )
            : null,
          scope
            ? h(
                "div",
                { style: { display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" } },
                h("span", { style: { fontSize: 11.5, opacity: 0.6 } },
                  cur ? "已覆盖：" + JSON.stringify(cur) : "尚未覆盖（当前跟随全局）"),
                h("button", {
                  style: { fontSize: 11, padding: "2px 8px", cursor: "pointer",
                           visibility: cur ? "visible" : "hidden" },
                  disabled: !!busy,
                  onClick: function () { setSessionCfg(scope, null); }
                }, "恢复跟随全局")
              )
            : null
        );
      })();

      /* ---------- 基础设置页 ---------- */
      var basicTab = [
        h(
          "div",
          { style: S.card },
          h(
            "div",
            { style: S.cardHead },
            h("span", { style: S.cardTitle }, "控制"),
            h(
              "div",
              { style: { display: "flex", gap: 8 } },
              h(
                "button",
                {
                  style: S.btn(trim.enabled ? "" : "primary"),
                  disabled: busy === "trim",
                  onClick: function () { toggle("trim", !trim.enabled); },
                },
                trim.enabled ? "关闭裁剪" : "开启裁剪"
              ),
              h(
                "button",
                {
                  style: S.btn(guard.enabled ? "" : "primary"),
                  disabled: busy === "guard",
                  onClick: function () { toggle("guard", !guard.enabled); },
                },
                guard.enabled ? "关闭护栏" : "开启护栏"
              ),
              h(
                "button",
                {
                  style: S.btn(busy === "trim-now" ? "busy" : "primary"),
                  disabled: busy === "trim-now",
                  onClick: trimNow,
                },
                "立即清理"
              )
            )
          ),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 6 } },
            "所有会话统一按通用模式处理：思维链换成占位、工具参数清空、" +
              "工具输出换占位，消息骨架全部保留。想给某个会话单独调，用下面的「配置作用域」。"
          ),
          scopeCard,

          NumRow({ scope: scope,
            label: "记忆保留", first: true, k: "keep", unit: "轮", min: 1,
            value: scopedVal("keepTurns") || "",
            tip: "过程记得住",
            onSet: function (v) { setScoped({ keepTurns: v }); },
          }),
          NumRow({ scope: scope,
            label: "工具原文保留", k: "near", unit: "轮", min: 1,
            value: scopedVal("nearTurns") || "",
            tip: "更早的只留正文，省钱最多",
            onSet: function (v) { setScoped({ nearTurns: v }); },
          }),
          NumRow({ scope: scope,
            label: "正文保留", k: "deep", unit: "轮", min: 0,
            /* 【2026-12-12】与「老正文」联动置灰。
               deepTrim=false 时正文永远不换占位，这个轮数没有任何消费者，
               所以置灰 + 换提示语，不让它伪装成可调。 */
            disabled: scopedVal("deepTrim") === false,
            value: (function () {
              var d = scopedVal("deepTurns");
              return d > 0 ? d : (trim.deepTurnsEffective || "");
            })(),
            tip: scopedVal("deepTrim") === false
              ? "已失效：「老正文」未勾选，正文永不换占位，这个轮数不起作用"
              : "再往外的老历史连正文也换占位，0=自动（记忆保留+100）",
            onSet: function (v) { setScoped({ deepTurns: v }); },
          }),

          ChkRow({ scope: scope,
            label: "裁剪时生成摘要", k: "sum", first: true,
            checked: scopedVal("summaryEnabled") !== false,
            tip: "把被压掉的历史要点写成一条消息留在正文里。压缩代理已做摘要时建议关",
            onSet: function (v) { setScoped({ summaryEnabled: v }); },
          }),
          scopedVal("summaryEnabled") !== false
            ? ChkRow({ scope: scope,
                label: "用模型做滚动总结", k: "summodel",
                checked: scopedVal("summaryUseModel") !== false,
                tip: "后台把丢掉的原文交给模型重写成摘要，更准但每次裁剪多一次小请求（约 ¥0.01）",
                onSet: function (v) { setScoped({ summaryUseModel: v }); },
              })
            : null,

          ChkRow({ scope: scope,
            label: "预算跟随模型窗口", k: "auto", first: true,
            checked: scopedVal("autoBudget") !== false,
            tip: "按当前模型 contextWindow 自动收紧，切换小窗口模型不会一上来就爆",
            onSet: function (v) { setScoped({ autoBudget: v }); },
          }),
          scopedVal("autoBudget") !== false && trim.liveWindow && trim.liveWindow.value
            ? h(
                "div",
                { style: { marginTop: 4, marginLeft: 24, fontSize: 11.5, opacity: 0.55 } },
                "当前模型 " + (trim.liveWindow.model || "-") +
                  " · 窗口 " + fmt(trim.liveWindow.value) + " token → 预算按 " +
                  String(Math.round((scopedVal("budgetRatio") != null ? scopedVal("budgetRatio") : 0.85) * 100)) + "% 算"
              )
            : scopedVal("autoBudget") !== false
            ? h(
                "div",
                { style: { marginTop: 4, marginLeft: 24, fontSize: 11.5, opacity: 0.45 } },
                "还没拿到模型窗口（下一次请求后自动识别）"
              )
            : null,
          scopedVal("autoBudget") !== false
            ? h(
                "div",
                { style: { marginTop: 6, marginLeft: 24 } },
                PctRow({ scope: scope,
                  label: "窗口占比", k: "ratio", min: 0.2, max: 1, step: 5, dflt: 0.85,
                  value: scopedVal("budgetRatio"),
                  tip: "1 字≈1 token 的最坏情况，留给系统和回复",
                  onSet: function (v) { setScoped({ budgetRatio: v }); },
                })
              )
            : null,

          NumRow({ scope: scope,
            label: "手设预算上限", k: "budget", step: 50000, min: 0,
            value: scopedVal("budgetChars") != null ? scopedVal("budgetChars") : "",
            tip: "token。已不参与触发判断，只作为硬线兜底：真撑到这里才强制往前清",
            onSet: function (v) { setScoped({ budgetChars: v }); },
          }),
          (function () {
            // 这一行必须按作用域显示：先前固定读全局，选会话后看起来像没生效。
            var _statMap2 = {};
            (trim.sessions || []).forEach(function (x) { _statMap2[x.key] = x; });
            var _st = scope ? _statMap2[scope] : null;
            var _ov2 = scope ? (trim.sessionOverrides || {})[scope] : null;
            var _autoOn = _ov2 && _ov2.autoBudget !== undefined
              ? _ov2.autoBudget !== false
              : trim.autoBudget !== false;
            var _hand = _ov2 && _ov2.budgetChars != null ? _ov2.budgetChars : trim.budgetChars;
            var _eff;
            if (scope) {
              _eff = _st && _st.effectiveBudget != null ? _st.effectiveBudget : _hand;
            } else {
              _eff = trim.effectiveBudget != null ? trim.effectiveBudget : trim.budgetChars;
            }
            var _narrowed = _autoOn && _eff != null && _hand != null && _eff < _hand;
            return h(
              "div",
              { style: { marginTop: 4, fontSize: 12 } },
              h("span", { style: { opacity: 0.55 } }, scope ? "该会话实际按 " : "本次实际按 "),
              h("b", null, fmt(_eff)),
              h("span", { style: { opacity: 0.55 } }, " token 算" + (_narrowed ? "（已被模型窗口收窄）" : ""))
            );
          })(),

          /* 【2026-12-12】触发水位这一行改成「只读展示阶梯水位」。
             原因：触发线已由阶梯机制接管（窗口 × 阶梯比例），手改 triggerRatio
             不再影响触发，留着可编辑的输入框会让用户以为改了有效。
             这里改成展示当前会话的阶梯水位 + 校准系数，并说明来源。 */
          (function () {
            var _lm = {}; (trim.sessions || []).forEach(function (x) { _lm[x.key] = x; });
            var _ls = scope ? _lm[scope] : null;
            var _water = _ls && _ls.ladderWatermark != null
              ? _ls.ladderWatermark
              : (trim.ladder && trim.ladder.watermark != null ? trim.ladder.watermark : 0.2);
            var _calib = _ls && _ls.calibRatio != null ? _ls.calibRatio : 1;
            var _samples = _ls && _ls.calibSamples ? _ls.calibSamples : 0;
            var _win = trim.liveWindow && trim.liveWindow.value;
            var _line = _win ? Math.floor(_win * _water) : null;
            return h(
              "div",
              { style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
              h("span", { style: S.k }, "阶梯水位"),
              h("b", null, String(Math.round(_water * 100)) + "%"),
              h("span", { style: { opacity: 0.55, fontSize: 11.5 } },
                _line
                  ? "下次在 " + fmt(_line) + " token 处动刀"
                  : "（拿到模型窗口后显示具体 token 数）"),
              h("span", { style: { opacity: 0.45, fontSize: 11.5 } },
                (function () {
                  var _st = scopedVal("ladderStart"); _st = _st != null ? _st : 0.20;
                  var _sp = scopedVal("ladderStep"); _sp = _sp != null ? _sp : 0.20;
                  return "首次 " + Math.round(_st * 100) + "%，之后每次压完按实际占比 +" + Math.round(_sp * 100) + "% 抬高";
                })())
            );
          })(),
          (function () {
            var _lm2 = {}; (trim.sessions || []).forEach(function (x) { _lm2[x.key] = x; });
            var _ls2 = scope ? _lm2[scope] : null;
            var _c = _ls2 && _ls2.calibRatio != null ? _ls2.calibRatio : 1;
            var _n = _ls2 && _ls2.calibSamples ? _ls2.calibSamples : 0;
            if (!_n) {
              return h("div", { style: { marginTop: 4, marginLeft: 24, fontSize: 11.5, opacity: 0.45 } },
                "估算校准：还没采样（下一次请求后自动学习）");
            }
            return h("div", { style: { marginTop: 4, marginLeft: 24, fontSize: 11.5, opacity: 0.55 } },
              "估算校准：真实 token ÷ 估算 = " + _c.toFixed(3) +
              "（已采样 " + _n + " 次）。系数越偏离 1，说明字符估算越不准");
          })(),

          trim.pending ? h("div", { style: S.note }, "已排入手动清理，下一次请求时执行") : null,
          h("div", { style: S.hint }, "开关和模式都即时生效，不用重启。")
        ),
      ];

      /* ---------- 高级设置页 ---------- */
      var advTab = [
        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "整理节奏")),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 4 } },
            "这一组决定「多久动一次刀、动得多狠」。动一次 = KV 前缀失效 = 整段按原价重算，" +
              "所以宁可不常动、一动就压到位。"
          ),
          h(
            "div",
            { style: { opacity: 0.45, fontSize: 11.5, marginBottom: 6 } },
            "注意：触发时机由「阶梯水位」接管（默认窗口 20% 起、每次压完 +20%），" +
              "下面三项就是它的全部旋钮。压完剩多少就是多少，没有「压到多少」的目标值。"
          ),
          // 高级项同样支持按会话覆盖，所以作用域选择器在这里也要有，
          // 否则在高级页改的值只能落到全局，用户没法给某个会话单独调。
          scopeCard,
          /* 【2026-12-12】阶梯水位三项改成可编辑。
             这三项就是「什么时候动刀」的全部旋钮：
               首次水位 —— 涨到窗口百分之几第一次动刀（默认 20%）
               阶梯步长 —— 每次压完，触发线在「实际占比」之上再抬多少（默认 20%）
               封顶     —— 抬到多少就不再抬，交给硬线兜底（默认 100%）
             用户原话：「可以把增加的水位20%放在这里方便修改」。 */
          PctRow({ scope: scope,
            label: "首次水位", k: "lstart", first: true, min: 0.05, max: 1, step: 5, dflt: 0.20,
            value: scopedVal("ladderStart"),
            tip: "涨到窗口这么多第一次动刀（默认 20%）",
            onSet: function (v) { setScoped({ ladderStart: v }); },
          }),
          PctRow({ scope: scope,
            label: "阶梯步长", k: "lstep", min: 0.02, max: 1, step: 5, dflt: 0.20,
            value: scopedVal("ladderStep"),
            tip: "每次压完，下次触发线 = 压完实际占比 + 这个数（默认 20%）",
            onSet: function (v) { setScoped({ ladderStep: v }); },
          }),
          PctRow({ scope: scope,
            label: "水位封顶", k: "lceil", min: 0.1, max: 1, step: 5, dflt: 1.0,
            value: scopedVal("ladderCeil"),
            tip: "触发线最多抬到这里（默认 100% = 不封顶）",
            onSet: function (v) { setScoped({ ladderCeil: v }); },
          }),
          PctRow({ scope: scope,
            label: "占位上限", k: "noise", min: 0.1, max: 0.95, step: 5, dflt: 0.55,
            value: scopedVal("noiseRatio"),
            tip: "历史里纯占位的比例超过它就整段清掉最旧的",
            onSet: function (v) { setScoped({ noiseRatio: v }); },
          }),
          /* 【2026-12-12】「批量整理」整项删除：它是阶梯水位之前的产物，
             靠「攒够 N 轮定时整理」压制体积。现在触发只由体积决定，
             留着这个旋钮只会让人以为还有第二条触发路径（实际上写了也不该生效）。
             用户原话：「我们阶梯的，所以这个不需要容易误导」。
             「压缩到」同样删除：lowWater 从未被 applyBudget 消费过，
             一直是只写不读的死参数，面板上摆着就是误导。 */
          h(
            "div",
            { style: { marginTop: 8, opacity: 0.45, fontSize: 11.5 } },
            "触发只由体积决定：涨到阶梯水位就动刀，压完按实际占比抬线。" +
              "「批量整理」「压缩到」「旧历史占额」三个旧旋钮已随旧机制一起删除。"
          )
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "压什么")),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 4 } },
            "关掉某一项就完全不碰它。四项全开 = 通用模式。"
          ),
          ChkRow({ scope: scope,
            label: "思维链", k: "tr", first: true,
            checked: scopedVal("trimReasoning") !== false,
            tip: "推理过程换「（略）」，最省的一类",
            onSet: function (v) { setScoped({ trimReasoning: v }); },
          }),
          ChkRow({ scope: scope,
            label: "工具参数", k: "tc",
            checked: scopedVal("trimToolCalls") !== false,
            tip: "实测这里占助手消息体积的 55%，比思维链还大",
            onSet: function (v) { setScoped({ trimToolCalls: v }); },
          }),
          ChkRow({ scope: scope,
            label: "工具输出", k: "tres",
            checked: scopedVal("trimToolResults") !== false,
            tip: "只留首行 +（略），近端窗口内仍保留原文",
            onSet: function (v) { setScoped({ trimToolResults: v }); },
          }),
          ChkRow({ scope: scope,
            label: "老正文", k: "dt",
            checked: scopedVal("deepTrim") === true,
            tip: "勾选后，超过「正文保留」轮数的老对话正文也换占位。默认关闭：正文有信息量，删了要重算 KV 前缀",
            onSet: function (v) { setScoped({ deepTrim: v }); },
          }),
          ChkRow({ scope: scope,
            label: "剔除旧图片", k: "img", first: true,
            checked: scopedVal("trimImages") !== false,
            tip: "和工具原文同轮次。只换成占位引用，模型仍知道那里有过一张图",
            onSet: function (v) { setScoped({ trimImages: v }); },
          }),
          // 【2026-12-10】占位文案原来只能改 cordis.patch.yml。不能为空——
          // 空串会让「这里被压掉了」的信号消失，模型会以为真没内容。
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "占位文案"),
            h("input", {
              style: { width: 96, fontSize: 12.5, padding: "4px 8px", borderRadius: 8,
                       border: "1px solid rgba(255,255,255,.16)", background: "rgba(0,0,0,.25)",
                       color: "inherit", fontFamily: "inherit" },
              type: "text",
              key: "k-ph-" + trim.placeholder,
              defaultValue: trim.placeholder || "…",
              onBlur: function (e) {
                var v = String(e.target.value || "").trim();
                if (v.length >= 1 && v.length <= 40 && v !== trim.placeholder) setCfg({ placeholder: v });
              },
            }),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "被压掉的内容换成这个，1~40 字，不能为空")
          )
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "分级摘要")),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 4 } },
            "历史按「每节多少字」切成等份，逐节交给模型写成摘要；同级攒够就合并升一级。" +
              "层级越高覆盖越广、字数越少。"
          ),
          NumRow({ scope: scope,
            label: "单节字数", first: true, k: "seg", unit: "字", min: 1000, max: 30000, step: 1000,
            value: scopedVal("segChars") != null ? scopedVal("segChars") : 8000,
            tip: "一节覆盖多少原文。调小 = 细节记得更清但模型调用变多；调大 = 省钱但中间细节容易丢。" +
                 "建议不超过 10000——送模型时还要带提示词和旧摘要，超了容易失真",
            onSet: function (v) { setScoped({ segChars: v }); },
          }),
          h(
            "div",
            { style: { marginTop: 6, padding: "8px 10px", borderRadius: 8,
                       background: "rgba(255,255,255,.04)", fontSize: 11.5, lineHeight: 1.7 } },
            h("div", { style: { opacity: 0.6 } }, "合并规则：2 个一级 → 二级 · 3 个二级 → 三级 · 4 个三级 → 四级……"),
            h("div", { style: { opacity: 0.45 } }, "同级凑不够就原样留着，不强行拼凑。节数越多收敛后留下的摘要越少。")
          )
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "摘要超时")),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 4 } },
            "两段式：第一段到点先看「是不是还在出字」——还在出就继续跑，完全没动静才换模型。" +
              "用户判据是「两分钟到五分钟就该出结果了」。这两项是进程级常量，只走全局。"
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "判卡 / 总上限"),
            h("input", {
              style: S.input, type: "number", min: 30, step: 30,
              key: "k-sa-" + trim.summaryAttemptMs,
              defaultValue: Math.round((trim.summaryAttemptMs || 120000) / 1000),
              onBlur: function (e) {
                var v = Number(e.target.value) * 1000;
                if (v >= 30000 && v !== trim.summaryAttemptMs) setCfg({ summaryAttemptMs: v });
              },
            }),
            h("span", { style: { opacity: 0.45 } }, "/"),
            h("input", {
              style: S.input, type: "number", min: 60, step: 60,
              key: "k-st-" + trim.summaryTotalMs,
              defaultValue: Math.round((trim.summaryTotalMs || 300000) / 1000),
              onBlur: function (e) {
                var v = Number(e.target.value) * 1000;
                if (v >= 60000 && v !== trim.summaryTotalMs) setCfg({ summaryTotalMs: v });
              },
            }),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "秒")
          )
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "循环护栏阈值")),
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 4 } },
            "原来只能看不能改（写死在 cordis.patch.yml）。现在改完即时生效，写进 mode 文件。"
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "重复报警 / 中断"),
            h("input", {
              style: S.input, type: "number", min: 1,
              key: "k-warn-" + guard.warnTimes,
              defaultValue: guard.warnTimes,
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1 && v !== guard.warnTimes) setCfg({ warnTimes: v });
              },
            }),
            h("span", { style: { opacity: 0.45 } }, "/"),
            h("input", {
              style: S.input, type: "number", min: 1,
              key: "k-abort-" + guard.abortTimes,
              defaultValue: guard.abortTimes,
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1 && v !== guard.abortTimes) setCfg({ abortTimes: v });
              },
            }),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "次")
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "长思考报警 / 弹窗"),
            h("input", {
              style: S.input, type: "number", min: 1000, step: 1000,
              key: "k-tw-" + guard.thinkWarnChars,
              defaultValue: guard.thinkWarnChars,
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1000 && v !== guard.thinkWarnChars) setCfg({ thinkWarnChars: v });
              },
            }),
            h("span", { style: { opacity: 0.45 } }, "/"),
            h("input", {
              style: S.input, type: "number", min: 1000, step: 1000,
              key: "k-ta-" + guard.thinkAbortChars,
              defaultValue: guard.thinkAbortChars,
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1000 && v !== guard.thinkAbortChars) setCfg({ thinkAbortChars: v });
              },
            }),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "字")
          )
        ),
      ];

      /* ---------- 日志页（默认首页） ---------- */
      // 【2026-12-10】点开哪个会话，就看哪个会话的清理明细。
      // 用户原话：「上面那些数据展示的是其中一个会话的吗？那可以改成下面这个会话，
      // 可以点击打开这个会话独有数据」；随后定下版式：
      // 「将回话进度移到上面，下面就是回话的详情，点击这个回话的，就会展示这个回话」。
      // 所以顺序是：会话进度（可点） → 该会话的清理详情 → 护栏 → 日志。
      var curSess = null;
      if (trim.sessions && trim.sessions.length) {
        for (var _si = 0; _si < trim.sessions.length; _si++) {
          if (trim.sessions[_si].key === pickedSession) { curSess = trim.sessions[_si]; break; }
        }
        if (!curSess) curSess = trim.sessions[0];
      }
      var shownLast = (curSess && curSess.lastRun) || null;
      // 【2026-12-11】日志页所有地方都要能认出「这是哪个会话」——ID 太像了。
      var tmap = titleMapOf(trim);
      var curName = curSess ? nameOf(tmap, curSess.key) : "";

      var logTab = [
        // ① 会话进度：列表，可点选
        h(
          "div",
          { style: S.card },
          h(
            "div",
            { style: S.cardHead },
            h("span", { style: S.cardTitle }, "会话进度"),
            h("span", { style: S.muted }, (trim.sessions ? trim.sessions.length : 0) + " 个会话")
          ),
          trim.sessions && trim.sessions.length
            ? trim.sessions.map(function (s) {
                var on = curSess && s.key === curSess.key;
                return h(
                  "div",
                  {
                    key: s.key,
                    onClick: function () { setPickedSession(s.key); },
                    style: {
                      display: "flex",
                      justifyContent: "space-between",
                      alignItems: "baseline",
                      padding: "7px 9px",
                      marginBottom: 3,
                      borderRadius: 7,
                      cursor: "pointer",
                      fontSize: 13,
                      background: on ? "rgba(80,160,255,.14)" : "rgba(255,255,255,.02)",
                      border: "1px solid " + (on ? "rgba(80,160,255,.42)" : "rgba(255,255,255,.07)"),
                    },
                  },
                  h(
                    "span",
                    { style: { display: "flex", alignItems: "baseline", gap: 8, minWidth: 0 } },
                    h(
                      "span",
                      { style: { opacity: on ? 0.98 : 0.62, fontSize: 13, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" } },
                      nameOf(tmap, s.key)
                    ),
                    h(
                      "span",
                      { style: { opacity: on ? 0.5 : 0.32, fontFamily: "ui-monospace, Menlo, Consolas, monospace", fontSize: 11 } },
                      shortSid(s.key)
                    )
                  ),
                  h(
                    "span",
                    { style: { opacity: on ? 0.95 : 0.55, fontSize: 12.5, whiteSpace: "nowrap" } },
                    /* 【2026-12-12】列表里直接显示水位，不用点进去看。
                       格式：`24.3% → 20%` 表示当前 24.3%、下次 20% 动刀（已超，会动刀）。
                       窗口未知时只显示条数，不显示百分比。 */
                    (s.waterPct != null && s.ladderWatermark != null
                      ? (s.waterPct * 100).toFixed(1) + "% → " + (s.ladderWatermark * 100).toFixed(0) + "%"
                      : "已清到 " + s.cleanedUpTo + " / 当前 " + s.totalMessages + " 条")
                  )
                );
              })
            : h("div", { style: S.muted }, "暂无记录")
        ),

        // ② 该会话的清理详情
        h(
          "div",
          { style: S.card },
          h(
            "div",
            { style: S.cardHead },
            h(
              "span",
              { style: S.cardTitle },
              "上次清理",
              curSess
                ? h("span", { style: { opacity: 0.5, fontSize: 11.5, fontWeight: 400, marginLeft: 8 } },
                    curName + " · " + shortSid(curSess.key))
                : null
            ),
            shownLast ? h("span", { style: S.muted }, shownLast.at) : null
          ),
          /* 【2026-12-12】当前水位 / 下次裁剪水位。
             放在「上次清理」卡片顶部：这一屏本来就是看体积的，水位跟清理明细是同一件事的两面。 */
          (function () {
            if (!curSess) return null
            var w = curSess.windowTokens
            var curTok = curSess.curTokens
            var trigPct = curSess.ladderWatermark
            var trigTok = curSess.triggerAt
            var pct = curSess.waterPct
            var rows = []
            rows.push(h(Line, {
              k: "当前水位",
              v: (pct == null ? "—" : (pct * 100).toFixed(1) + "%")
                + (curTok != null && w ? "（" + fmt(curTok) + " / " + fmt(w) + " token）" : ""),
            }))
            rows.push(h(Line, {
              k: "下次裁剪水位",
              v: (trigPct == null ? "—" : (trigPct * 100).toFixed(0) + "%")
                + (trigTok ? "（" + fmt(trigTok) + " token 处动刀）" : ""),
            }))
            rows.push(h(WaterBar, { curPct: pct, trigPct: trigPct }))
            // 还差多少才动刀：直接给绝对值，不用心算
            if (curTok != null && trigTok) {
              var gap = trigTok - curTok
              /* 【2026-12-12】去掉「约 N 条消息量级」。
                 那个数是用 gap ÷ 平均每条 token 算的，而「平均每条」随内容剧烈波动
                 （一条工具输出可能顶几十条短消息），算出来会给出 4070 这种离谱数字，
                 比不给还误导。只留准确的两项：还差多少 token、当前百分比。 */
              rows.push(h("div", { style: { fontSize: 11.5, opacity: 0.45, marginTop: 2 } },
                gap > 0
                  ? "还差 " + fmt(gap) + " token 到下次动刀"
                  : "已到/超过水位，下一次请求会动刀"))
            }
            return h("div", null, rows)
          })(),
          shownLast
            ? h(
                "div",
                null,
                h(Line, { k: "区间", v: "0 ~ " + shownLast.keepFrom + "（保留 " + shownLast.kept + " 轮）" }),
                h(Line, { k: "保留正文块", v: String(shownLast.textKept) }),
                h(Line, { k: "思维链瘦身", v: String(shownLast.reasoning) }),
                h(Line, { k: "丢弃工具调用", v: String(shownLast.toolCall) }),
                h(Line, { k: "丢弃工具结果", v: String(shownLast.toolResult) }),
                h(Line, { k: "整条删除", v: String(shownLast.dropped) }),
                h(Line, { k: "本次省 token", v: fmt(shownLast.saved) })
              )
            : h("div", { style: S.muted }, curSess ? "该会话本进程还没清理过" : "本进程还没清理过")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "护栏统计")),
          h(Line, { k: "重复报警 / 中断", v: (gs.warns || 0) + " / " + (gs.aborts || 0) + " 次" }),
          h(Line, { k: "长思考报警 / 中断", v: (gs.longWarns || 0) + " / " + (gs.longAborts || 0) + " 次" }),
          gs.last ? h(Line, { k: "最近事件", v: gs.last.at + " " + gs.last.kind }) : null
        ),

        h(
          "div",
          { style: S.card },
          h(
            "div",
            { style: S.cardHead },
            h("span", { style: S.cardTitle }, "日志"),
            h(
              "span",
              { style: { display: "flex", gap: 6 } },
              h(
                "button",
                {
                  style: S.btn("primary"),
                  onClick: function () {
                    setLogFilter(logFilter === "session" ? "all" : "session");
                  },
                },
                logFilter === "session" ? "只看本会话" : "全部会话"
              )
            )
          ),
          h("div", { style: S.hint, marginTop: 0, marginBottom: 8 },
            logFilter === "session" && curSess
              ? "只显示「" + curName + "」这个会话的行"
              : "显示全部会话的日志（每行的 session=… 后面是它的中文名）"),
          // 【2026-12-11】反转顺序：最新的日志放在最上面。
          // 用户原话：「最新的消息应该在最上面」。
          // 日志文件是追加写的（旧→新），直接渲染会让人每次都要滚到底部，
          // 而看日志时的关注点永远是最新发生了什么。
          // 只反展示层，不动 filterLog 的过滤语义（它按 session 匹配，顺序无关）。
          h("pre", { style: S.mono }, decorateLog(filterLog(data.logLines, logFilter === "session" ? (curSess && curSess.key) : null), tmap).reverse().join("\n") || "（空）")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "护栏日志")),
          h("pre", { style: S.mono }, (data.guardLogLines || []).join("\n") || "（空）")
        ),
      ];

      var TABS = [
        { id: "basic", label: "基础设置" },
        { id: "adv", label: "高级设置" },
        { id: "log", label: "日志" },
      ];

      return h(
        "div",
        { style: S.wrap },

        h(
          "div",
          { style: S.head },
          h("span", { style: S.title }, "上下文裁剪 & 循环护栏"),
          h("span", { style: S.badge(trim.enabled) }, "裁剪" + (trim.enabled ? " 开" : " 关")),
          h("span", { style: S.badge(guard.enabled) }, "护栏" + (guard.enabled ? " 开" : " 关"))
        ),

        // 顶层页签
        h(
          "div",
          { style: { display: "flex", gap: 6, marginBottom: 12 } },
          TABS.map(function (t) {
            return h(
              "button",
              {
                key: t.id,
                style: S.chip(tab === t.id),
                disabled: !!busy,
                onClick: function () { setTab(t.id); },
              },
              t.label
            );
          })
        ),

        tab === "basic" ? h("div", null, basicTab) : null,
        tab === "adv" ? h("div", null, advTab) : null,
        tab === "log" ? h("div", null, logTab) : null
      );
    }

    function apply(ctx) {
      ctx.slots.inject("settings.section", function () {
        ctx.slots.register(
          { name: "settings.section", id: "reasoning-context-trim", order: 440, label: "上下文裁剪" },
          function () {
            return h(Panel);
          }
        );
      });
    }

    var inject = ["slots"];
    module.exports = { apply: apply, inject: inject };
    return module.exports;
  },
});
