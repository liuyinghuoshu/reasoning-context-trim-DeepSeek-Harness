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
      // 所有字段都读「当前作用域的生效值」，写入也按作用域分发。
      var ss = React.useState("");
      var scope = ss[0];
      var setScope = ss[1];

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

      // 【2026-11-26】按会话覆盖：sessionConfig 传 null 表示清除该会话覆盖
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
      var last = trim.lastRun;
      var gs = guard.stats || {};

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
          // 【2026-11-28】原「专用模式(purge)」已移除——那是 QQ 时代的产物，
          // 用来给特定会话单独清掉「没有正文的助手消息」。现在按会话覆盖
          // （sessionOverrides）能更细地控制每个会话，双轨留着只会让人困惑。
          // 后端仍兼容 mode/targetSessions 两个字段（防止旧配置行为突变），
          // 但界面不再暴露。固定按通用模式（trim）工作。
          h(
            "div",
            { style: { opacity: 0.5, fontSize: 11.5, marginBottom: 6 } },
            "所有会话统一按通用模式处理：思维链换成占位、工具参数清空、" +
              "工具输出换占位，消息骨架全部保留。想给某个会话单独调，" +
              "用下面的「配置作用域」。"
          ),

          // 【2026-11-26】作用域选择器：全局 or 某个会话。
          // 选中会话后，下面所有字段都变成该会话的独立配置（留空则跟随全局）。
          (function () {
            var ov = trim.sessionOverrides || {};
            var ovCount = Object.keys(ov).length;
            // 【2026-11-28】只列出「有压缩意义」的会话：>=500KB。
            // 小于 500KB 的会话本来就不会触发裁剪（预算至少 20 万 token，
            // 500KB 明文约十几万 token，远够不上），列出来只是噪音。
            // 例外：已经设了覆盖的会话即使变小也要保留，否则用户没法在这里取消它。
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
              { style: { marginTop: 12, padding: "8px 10px", borderRadius: 6,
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
          })(),
          h(
            "div",
            { style: { marginTop: 10, display: "flex", alignItems: "center", gap: 8 } },
            h("span", { style: S.k }, "记忆保留"),
            h("input", {
              style: S.input,
              type: "number",
              min: 1,
              key: "k-keep-" + scope,
              defaultValue: scopedVal("keepTurns") || "",
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1 && v !== scopedVal("keepTurns")) setScoped({ keepTurns: v });
              },
            }),
            h("span", null, "轮"),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "过程记得住")
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8 } },
            h("span", { style: S.k }, "工具原文保留"),
            h("input", {
              style: S.input,
              type: "number",
              min: 1,
              key: "k-near-" + scope,
              defaultValue: scopedVal("nearTurns") || "",
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 1 && v !== scopedVal("nearTurns")) setScoped({ nearTurns: v });
              },
            }),
            h("span", null, "轮"),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "更早的只留正文，省钱最多")
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8 } },
            h("span", { style: S.k }, "正文保留"),
            h("input", {
              style: S.input,
              type: "number",
              min: 0,
              key: "k-deep-" + scope,
              defaultValue: (function () {
                var d = scopedVal("deepTurns");
                return d > 0 ? d : (trim.deepTurnsEffective || "");
              })(),
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 0 && v !== scopedVal("deepTurns")) setScoped({ deepTurns: v });
              },
            }),
            h("span", null, "轮"),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "再往外的老历史连正文也换占位，0=自动（记忆保留+100）")
          ),
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8 } },
            h("input", {
              type: "checkbox",
              key: "k-sum-" + scope,
              defaultChecked: scopedVal("summaryEnabled") !== false,
              onChange: function (e) {
                setScoped({ summaryEnabled: !!e.target.checked });
              },
            }),
            h("span", { style: S.k }, "裁剪时生成摘要"),
            h(
              "span",
              { style: { opacity: 0.45, fontSize: 11.5 } },
              "把被压掉的历史要点写成一条消息留在正文里"
            )
          ),
          scopedVal("summaryEnabled") !== false
            ? h(
                "div",
                { style: { marginTop: 6, marginLeft: 24, display: "flex", alignItems: "center", gap: 8 } },
                h("input", {
                  type: "checkbox",
                  key: "k-summodel-" + scope,
              defaultChecked: scopedVal("summaryUseModel") !== false,
                  onChange: function (e) {
                    setScoped({ summaryUseModel: !!e.target.checked });
                  },
                }),
                h("span", { style: S.k }, "用模型做滚动总结"),
                h(
                  "span",
                  { style: { opacity: 0.45, fontSize: 11.5 } },
                  "后台把丢掉的原文交给模型重写成摘要，更准但每次裁剪多一次小请求（约 ¥0.01）"
                )
              )
            : null,
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("input", {
              type: "checkbox",
              key: "k-auto-" + scope,
              defaultChecked: scopedVal("autoBudget") !== false,
              onChange: function (e) {
                setScoped({ autoBudget: !!e.target.checked });
              },
            }),
            h("span", { style: S.k }, "预算跟随模型窗口"),
            h(
              "span",
              { style: { opacity: 0.45, fontSize: 11.5 } },
              "按当前模型 contextWindow 自动收紧，切换小窗口模型不会一上来就爆"
            )
          ),
          scopedVal("autoBudget") !== false && trim.liveWindow && trim.liveWindow.value
            ? h(
                "div",
                { style: { marginTop: 4, marginLeft: 24, fontSize: 11.5, opacity: 0.55 } },
                "当前模型 " +
                  (trim.liveWindow.model || "-") +
                  " · 窗口 " +
                  fmt(trim.liveWindow.value) +
                  " token → 预算按 " +
                  String(Math.round((scopedVal("budgetRatio") != null ? scopedVal("budgetRatio") : 0.85) * 100)) +
                  "% 算"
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
                { style: { marginTop: 6, marginLeft: 24, display: "flex", alignItems: "center", gap: 8 } },
                h("span", { style: S.k }, "窗口占比"),
                h("input", {
                  style: S.input,
                  type: "number",
                  min: 20,
                  max: 100,
                  step: 5,
                  key: "k-ratio-" + scope,
              defaultValue: Math.round((scopedVal("budgetRatio") != null ? scopedVal("budgetRatio") : 0.85) * 100),
                  onBlur: function (e) {
                    var v = Number(e.target.value);
                    var r = v / 100;
                    if (r >= 0.2 && r <= 1 && r !== scopedVal("budgetRatio")) setScoped({ budgetRatio: r });
                  },
                }),
                h("span", null, "%"),
                h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "1 字≈1 token 的最坏情况，留给系统和回复")
              )
            : null,
          h(
            "div",
            { style: { marginTop: 8, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "手设预算上限"),
            h("input", {
              style: S.input,
              type: "number",
              min: 0,
              step: 50000,
              key: "k-budget-" + scope,
              defaultValue: scopedVal("budgetChars") != null ? scopedVal("budgetChars") : "",
              onBlur: function (e) {
                var v = Number(e.target.value);
                if (v >= 0 && v !== scopedVal("budgetChars")) setScoped({ budgetChars: v });
              },
            }),
            h("span", { style: { opacity: 0.45, fontSize: 11.5 } }, "token，超了立刻往前清")
          ),
          (function () {
            // 【2026-11-26 修】这一行必须按作用域显示：
            // 先前固定读全局 trim.effectiveBudget，导致选了会话（设 150 万）后
            // 下面仍显示全局的 80 万，看起来像设置没生效。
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
              // 有实测数据就用后端算好的；没有就按手设值显示
              _eff = _st && _st.effectiveBudget != null ? _st.effectiveBudget : _hand;
            } else {
              _eff = trim.effectiveBudget != null ? trim.effectiveBudget : trim.budgetChars;
            }
            var _narrowed = _autoOn && _eff != null && _hand != null && _eff < _hand;
            return h(
              "div",
              { style: { marginTop: 4, marginLeft: 0, fontSize: 12 } },
              h("span", { style: { opacity: 0.55 } }, scope ? "该会话实际按 " : "本次实际按 "),
              h("b", null, fmt(_eff)),
              h(
                "span",
                { style: { opacity: 0.55 } },
                " token 算" + (_narrowed ? "（已被模型窗口收窄）" : "")
              )
            );
          })(),
          h(
            "div",
            { style: { marginTop: 12, display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" } },
            h("span", { style: S.k }, "触发水位"),
            h("input", {
              style: S.input,
              type: "number",
              min: 30,
              max: 100,
              step: 5,
              key: "k-trig-" + scope,
              defaultValue: Math.round((scopedVal("triggerRatio") != null ? scopedVal("triggerRatio") : 1) * 100),
              onBlur: function (e) {
                var v = Number(e.target.value) / 100;
                if (v >= 0.3 && v <= 1 && v !== scopedVal("triggerRatio")) setScoped({ triggerRatio: v });
              },
            }),
            h("span", null, "%"),
            h(
              "span",
              { style: { opacity: 0.45, fontSize: 11.5 } },
              "涨到预算的这个比例就压缩。越高越省算力、越贴危险线"
            )
          ),
          trim.pending ? h("div", { style: S.note }, "已排入手动清理，下一次请求时执行") : null,
          h("div", { style: S.hint }, "开关和模式都即时生效，不用重启。")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "上次清理")),
          last
            ? h(
                "div",
                null,
                h(Line, { k: "时间", v: last.at }),
                h(Line, { k: "区间", v: "0 ~ " + last.keepFrom + "（保留 " + last.kept + " 轮）" }),
                h(Line, { k: "保留正文块", v: String(last.textKept) }),
                h(Line, { k: "思维链瘦身", v: String(last.reasoning) }),
                h(Line, { k: "丢弃工具调用", v: String(last.toolCall) }),
                h(Line, { k: "丢弃工具结果", v: String(last.toolResult) }),
                h(Line, { k: "整条删除", v: String(last.dropped) }),
                h(Line, { k: "本次省 token", v: fmt(last.saved) })
              )
            : h("div", { style: S.muted }, "本进程还没清理过")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "会话进度")),
          trim.sessions && trim.sessions.length
            ? trim.sessions.map(function (s) {
                return h(Line, {
                  key: s.key,
                  k: s.key.slice(0, 20) + "…",
                  v: "已清到 " + s.cleanedUpTo + " / 当前 " + s.totalMessages + " 条",
                });
              })
            : h("div", { style: S.muted }, "暂无记录")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "循环护栏")),
          h(Line, { k: "重复报警 / 中断", v: (gs.warns || 0) + " / " + (gs.aborts || 0) + " 次" }),
          h(Line, { k: "长思考报警 / 中断", v: (gs.longWarns || 0) + " / " + (gs.longAborts || 0) + " 次" }),
          h(Line, { k: "重复阈值", v: guard.warnTimes + " 次报警 · " + guard.abortTimes + " 次中断" }),
          h(Line, { k: "长思考阈值", v: fmt(guard.thinkWarnChars) + " 报警 · " + fmt(guard.thinkAbortChars) + " 弹窗" }),
          gs.last ? h(Line, { k: "最近事件", v: gs.last.at + " " + gs.last.kind }) : null
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "裁剪日志")),
          h("pre", { style: S.mono }, (data.logLines || []).join("\n") || "（空）")
        ),

        h(
          "div",
          { style: S.card },
          h("div", { style: S.cardHead }, h("span", { style: S.cardTitle }, "护栏日志")),
          h("pre", { style: S.mono }, (data.guardLogLines || []).join("\n") || "（空）")
        )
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
