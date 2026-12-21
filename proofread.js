/* =========================================================================
 * 本地文字校对引擎（隐迹 Mask Studio）
 * -------------------------------------------------------------------------
 * 纯本地规则引擎，不调用任何服务、不上传文本。
 * 模块设计参照「飞鹰智能文本校对系统」公开的四类能力：
 *   拼写/错别字、标点、语病搭配、敏感词检测。
 * 注意：飞鹰智校为哈工大讯飞联合实验室的商业系统（feiying.iflytek.com），
 *       并非开源项目，无法作为开源组件引入本静态离线站点。
 * 本引擎的错别字对照表、标点与语病规则均为本地内置规则，
 *       可在「校对工作台」中查看说明与开源参考（pycorrector / CTCResources）。
 * ========================================================================= */
(function () {
  'use strict';

  // 常见形近 / 音近错别字对照表（本地内置规则，参考公开中文纠错资源整理）
  const TYPO = [
    ['按装', '安装'], ['按步就班', '按部就班'], ['别出新裁', '别出心裁'],
    ['不加思索', '不假思索'], ['苍海桑田', '沧海桑田'], ['层峦迭嶂', '层峦叠嶂'],
    ['陈词烂调', '陈词滥调'], ['出人投地', '出人头地'], ['穿流不息', '川流不息'],
    ['惮精竭虑', '殚精竭虑'], ['独挡一面', '独当一面'], ['尔虞我诈', '尔虞我诈'],
    ['防碍', '妨碍'], ['幅射', '辐射'], ['天翻地复', '天翻地覆'], ['气慨', '气概'],
    ['一股作气', '一鼓作气'], ['悬梁刺骨', '悬梁刺股'], ['粗旷', '粗犷'],
    ['震憾', '震撼'], ['凑和', '凑合'], ['侯车室', '候车室'], ['迫不急待', '迫不及待'],
    ['既使', '即使'], ['一如继往', '一如既往'], ['草管人命', '草菅人命'],
    ['娇揉造作', '矫揉造作'], ['挖墙角', '挖墙脚'], ['一诺千斤', '一诺千金'],
    ['不径而走', '不胫而走'], ['峻工', '竣工'], ['不落巢臼', '不落窠臼'],
    ['烩炙人口', '脍炙人口'], ['打腊', '打蜡'], ['死皮癞脸', '死皮赖脸'],
    ['兰天白云', '蓝天白云'], ['鼎立相助', '鼎力相助'], ['再接再励', '再接再厉'],
    ['老俩口', '老两口'], ['黄梁美梦', '黄粱美梦'], ['了望', '瞭望'],
    ['水笼头', '水龙头'], ['杀戳', '杀戮'], ['痉孪', '痉挛'],
    ['美仑美奂', '美轮美奂'], ['罗唆', '啰唆'], ['蛛丝蚂迹', '蛛丝马迹'],
    ['萎糜不振', '萎靡不振'], ['沉缅', '沉湎'], ['名信片', '明信片'],
    ['默守成规', '墨守成规'], ['大姆指', '大拇指'], ['沤心沥血', '呕心沥血'],
    ['凭添', '平添'], ['出奇不意', '出其不意'], ['修茸', '修葺'],
    ['亲睐', '青睐'], ['磬竹难书', '罄竹难书'], ['入场卷', '入场券'],
    ['声名雀起', '声名鹊起'], ['发韧', '发轫'], ['搔痒病', '瘙痒病'],
    ['欣尝', '欣赏'], ['谈笑风声', '谈笑风生'], ['人情事故', '人情世故'],
    ['有持无恐', '有恃无恐'], ['额首称庆', '额手称庆'], ['追朔', '追溯'],
    ['鬼鬼崇崇', '鬼鬼祟祟'], ['金榜提名', '金榜题名'], ['走头无路', '走投无路'],
    ['趋之若骛', '趋之若鹜'], ['迁徒', '迁徙'], ['洁白无暇', '洁白无瑕'],
    ['九宵', '九霄'], ['渲泄', '宣泄'], ['寒喧', '寒暄'], ['弦律', '旋律'],
    ['膺品', '赝品'], ['不能自己', '不能自已'], ['尤如猛虎', '犹如猛虎'],
    ['竭泽而鱼', '竭泽而渔'], ['滥芋充数', '滥竽充数'], ['世外桃园', '世外桃源'],
    ['脏款', '赃款'], ['醮水', '蘸水'], ['蜇伏', '蛰伏'], ['装祯', '装帧'],
    ['饮鸠止渴', '饮鸩止渴'], ['坐阵', '坐镇'], ['旁证博引', '旁征博引'],
    ['灸手可热', '炙手可热'], ['姿意妄为', '恣意妄为'], ['委屈求全', '委曲求全'],
    ['食不裹腹', '食不果腹'], ['一张一驰', '一张一弛'], ['言简意骇', '言简意赅'],
    ['甘败下风', '甘拜下风'], ['自抱自弃', '自暴自弃'], ['针贬时弊', '针砭时弊'],
    ['泊来品', '舶来品'], ['脉博', '脉搏'], ['一愁莫展', '一筹莫展'],
    ['精萃', '精粹'], ['重迭', '重叠'], ['渡假村', '度假村'], ['松驰', '松弛'],
    ['床第之私', '床笫之私'], ['一幅对联', '一副对联'], ['一如反顾', '义无反顾']
  ].filter(([a, b]) => a !== b);

  const WORD_REPEAT = ['的的', '了了', '在在', '是是', '和和', '就就', '也也', '都都', '把把', '被被', '我我', '你你', '他他'];
  const GRAMMAR = [
    { re: /原因是因为/g, to: '原因是', note: '「原因」与「因为」语义重复' },
    { re: /大约(.{0,8}?)左右/g, to: '大约$1', note: '「大约」与「左右」语义重复' },
    { re: /防止(.{0,10}?)不再/g, to: '防止$1再', note: '否定叠加，语义相反' },
    { re: /避免(.{0,10}?)不/g, to: '避免$1', note: '否定叠加，语义相反' },
    { re: /差点没/g, to: '差点', note: '「差点没」易产生歧义' },
    { re: /进行进行/g, to: '进行', note: '动词重复' },
    { re: /可以堪/g, to: '堪称', note: '「可以」与「堪」重复' },
    { re: /亲眼目睹/g, to: '目睹', note: '「目睹」已含亲眼之意' },
    { re: /凯旋归来/g, to: '凯旋', note: '「凯旋」已含归来之意' }
  ];

  const PAIRS = [['「', '」'], ['《', '》'], ['（', '）'], ['【', '】'], ['“', '”'], ['‘', '’'], ['〈', '〉'], ['［', '］']];
  const TYPE_LABEL = {
    typo: '错别字', punct: '标点', grammar: '语病搭配', repeat: '重复词',
    format: '格式', sensitive: '敏感词'
  };

  let _id = 0;
  function make(type, start, end, original, suggestion, note, severity) {
    return {
      id: 'p' + (++_id), type, label: TYPE_LABEL[type], start, end,
      original, suggestion, note: note || '', severity: severity || 'warn'
    };
  }

  function overlaps(list, start, end) {
    return list.some((x) => start < x.end && end > x.start);
  }

  function check(text, opts) {
    const o = opts || {};
    const issues = [];
    const add = (type, start, end, original, suggestion, note, severity) => {
      if (!overlaps(issues, start, end)) issues.push(make(type, start, end, original, suggestion, note, severity));
    };

    // 1) 错别字 / 形近音近词
    if (o.typo !== false) {
      for (const [wrong, right] of TYPO) {
        let from = 0, p;
        while ((p = text.indexOf(wrong, from)) >= 0) {
          add('typo', p, p + wrong.length, wrong, right, '常见形近/音近误用');
          from = p + wrong.length;
        }
      }
    }

    // 2) 重复词
    if (o.repeat !== false) {
      for (const w of WORD_REPEAT) {
        let from = 0, p;
        while ((p = text.indexOf(w, from)) >= 0) {
          add('repeat', p, p + w.length, w, w[0], '疑似连续重复');
          from = p + w.length;
        }
      }
    }

    // 3) 语病 / 搭配
    if (o.grammar !== false) {
      for (const g of GRAMMAR) {
        g.re.lastIndex = 0;
        let m;
        while ((m = g.re.exec(text)) !== null) {
          const to = m[0].replace(g.re, g.to);
          add('grammar', m.index, m.index + m[0].length, m[0], to, g.note);
          if (!g.re.global) break;
        }
      }
    }

    // 4) 标点
    if (o.punct !== false) {
      const halfMap = { ',': '，', '.': '。', '?': '？', '!': '！', ':': '：', ';': '；' };
      const re = /[\u4e00-\u9fff]([,.:;?!])|([,.:;?!])[\u4e00-\u9fff]/g;
      let m;
      while ((m = re.exec(text)) !== null) {
        const ch = m[1] || m[2];
        const idx = m[0].indexOf(ch);
        add('punct', m.index + idx, m.index + idx + 1, ch, halfMap[ch], '中文语境建议使用全角标点');
      }
      const dupRe = /([。，、；：！？])\1+/g;
      while ((m = dupRe.exec(text)) !== null) {
        add('punct', m.index, m.index + m[0].length, m[0], m[1], '重复标点');
      }
      const qRe = /([，。、；：])([”」》】）])/g;
      while ((m = qRe.exec(text)) !== null) {
        add('punct', m.index, m.index + 2, m[0], m[2] + m[1], '句末点号应放在引号/括号外');
      }
      for (const [a, b] of PAIRS) {
        const ca = (text.match(new RegExp(a, 'g')) || []).length;
        const cb = (text.match(new RegExp(b, 'g')) || []).length;
        if (ca !== cb) {
          add('punct', 0, 0, '', '', `成对标点「${a}${b}」数量不一致（${a} ${ca} 个，${b} ${cb} 个）`, 'info');
        }
      }
    }

    // 5) 格式
    if (o.format !== false) {
      const fullRe = /[０-９Ａ-Ｚａ-ｚ]/g;
      let m;
      while ((m = fullRe.exec(text)) !== null) {
        const half = String.fromCharCode(m[0].charCodeAt(0) - 0xFEE0);
        add('format', m.index, m.index + 1, m[0], half, '全角字母/数字，建议统一为半角', 'info');
      }
      const spaceRe = / {2,}/g;
      while ((m = spaceRe.exec(text)) !== null) add('format', m.index, m.index + m[0].length, m[0], ' ', '连续空格', 'info');
      const tailRe = /[ \t]+$/gm;
      while ((m = tailRe.exec(text)) !== null) add('format', m.index, m.index + m[0].length, m[0], '', '行尾空格', 'info');
    }

    // 6) 敏感词
    if (o.sensitiveWords && o.sensitiveWords.length) {
      for (const w of o.sensitiveWords) {
        if (!w) continue;
        let from = 0, p;
        while ((p = text.indexOf(w, from)) >= 0) {
          add('sensitive', p, p + w.length, w, '', '命中自定义敏感词，建议确认是否需要脱敏', 'danger');
          from = p + w.length;
        }
      }
    }

    issues.sort((a, b) => a.start - b.start || a.end - b.end);
    return {
      issues,
      stats: {
        chars: text.length,
        total: issues.length,
        byType: issues.reduce((m, x) => { m[x.type] = (m[x.type] || 0) + 1; return m; }, {})
      }
    };
  }

  // 按位置倒序应用建议，避免索引偏移；无建议的项（如成对标点提示）跳过
  function apply(text, issues, ids) {
    const set = new Set(ids || []);
    const list = issues
      .filter((x) => set.has(x.id) && x.suggestion !== undefined && x.end > x.start)
      .sort((a, b) => b.start - a.start);
    let out = text;
    for (const x of list) {
      if (out.slice(x.start, x.end) !== x.original) continue;
      out = out.slice(0, x.start) + x.suggestion + out.slice(x.end);
    }
    return out;
  }

  window.MaskProofread = { check, apply, TYPE_LABEL, TYPO_COUNT: TYPO.length };
})();
