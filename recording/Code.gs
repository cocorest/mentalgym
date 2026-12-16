/**
 * 録画販売（3,000円）自動お渡しシステム
 *
 * ・申込ページ(recording/index.html)から「お支払い完了」の連絡を受け取り、スプレッドシートに記録
 * ・購入者に「受付しました」メール、あなたに「新しい申込」通知メールを送信
 * ・シートの「入金確認」にチェックを入れると、Zoom録画リンクとパスコードを購入者へ自動メール
 *
 * ★Zoomリンクとパスコードはこのコードに書かず、「スクリプト プロパティ」に保存します
 *   （GitHubは公開リポジトリのため、コードに書くと誰でも見られてしまいます）
 *
 * スクリプト プロパティ（プロジェクトの設定 → スクリプト プロパティ）
 *   ZOOM_URL      : Zoom録画のURL                         【必須】
 *   ZOOM_PASSCODE : 録画のパスコード                       【必須】
 *   OWNER_EMAIL   : 通知を受け取るアドレス（省略時はスクリプト所有者）
 *   AUTO_SEND     : "true" にすると入金確認を待たずに即送信（任意・非推奨）
 */

const SHEET_NAME = '申込一覧';
const PRODUCT = 'セミナー録画（3,000円）';
const SENDER_NAME = '個人版メンタルジム';
const HEADERS = ['受付日時', 'お名前', 'メールアドレス', '支払方法', '支払名義', '支払日', '備考', '入金確認', '送信日時'];
const COL = { name: 2, email: 3, check: 8, sentAt: 9 };

/** 最初に1回だけ実行：シート作成とトリガー設定 */
function setup() {
  const ss = SpreadsheetApp.getActive();
  let sh = ss.getSheetByName(SHEET_NAME);
  if (!sh) sh = ss.insertSheet(SHEET_NAME);
  sh.getRange(1, 1, 1, HEADERS.length).setValues([HEADERS]).setFontWeight('bold').setBackground('#fdf0f2');
  sh.setFrozenRows(1);
  sh.getRange(2, COL.check, sh.getMaxRows() - 1, 1).insertCheckboxes();

  ScriptApp.getProjectTriggers()
    .filter(t => t.getHandlerFunction() === 'onPaymentChecked')
    .forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('onPaymentChecked').forSpreadsheet(ss).onEdit().create();

  const p = PropertiesService.getScriptProperties();
  if (!p.getProperty('ZOOM_URL') || !p.getProperty('ZOOM_PASSCODE')) {
    throw new Error('スクリプト プロパティに ZOOM_URL と ZOOM_PASSCODE を設定してください（シートとトリガーは作成済み）');
  }
}

/** 申込ページからの送信を受け取る */
function doPost(e) {
  const p = (e && e.parameter) || {};
  if (p.website) return ok_(); // スパム対策（隠し項目に入力があれば無視）

  const name = clean_(p.name), email = clean_(p.email).toLowerCase();
  const method = clean_(p.method), payer = clean_(p.payer), paidAt = clean_(p.paidAt), memo = clean_(p.memo);
  if (!name || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !method || !payer) return ok_();

  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  let row;
  try {
    const sh = sheet_();
    sh.appendRow([new Date(), safe_(name), email, safe_(method), safe_(payer), safe_(paidAt), safe_(memo), false, '']);
    row = sh.getLastRow();
    sh.getRange(row, COL.check).insertCheckboxes();
  } finally {
    lock.releaseLock();
  }

  const props = PropertiesService.getScriptProperties();
  if (props.getProperty('AUTO_SEND') === 'true') {
    sendRecording_(row);
  } else {
    MailApp.sendEmail({
      to: email,
      name: SENDER_NAME,
      subject: '【受付完了】' + PRODUCT + 'のお申し込みありがとうございます',
      body:
        name + ' 様\n\n' +
        PRODUCT + 'のお申し込みありがとうございます。\n' +
        'お支払い完了のご連絡を受け付けました。\n\n' +
        '■ お支払い方法：' + method + '\n' +
        '■ お支払い名義：' + payer + '\n' +
        '■ お支払い日：' + paidAt + '\n\n' +
        '入金を確認でき次第、Zoom録画のリンクとパスコードをこのアドレスへお送りします。\n' +
        '今しばらくお待ちください。\n\n' + SENDER_NAME,
    });
  }

  MailApp.sendEmail({
    to: ownerEmail_(),
    subject: '【新規申込】' + name + ' 様（' + method + '）',
    body:
      '録画の申込がありました。入金を確認したら、シート「' + SHEET_NAME + '」の' + row + '行目の「入金確認」にチェックを入れてください。\n\n' +
      'お名前：' + name + '\nメール：' + email + '\n支払方法：' + method + '\n名義：' + payer +
      '\n支払日：' + paidAt + '\n備考：' + memo + '\n\n' + SpreadsheetApp.getActive().getUrl(),
  });

  return ok_();
}

/** 「入金確認」にチェック → 録画リンクを自動送信（インストール型トリガー） */
function onPaymentChecked(e) {
  const r = e.range;
  const sh = r.getSheet();
  if (sh.getName() !== SHEET_NAME) return;
  if (COL.check < r.getColumn() || COL.check > r.getLastColumn()) return;

  for (let row = Math.max(2, r.getRow()); row <= r.getLastRow(); row++) {
    if (sh.getRange(row, COL.check).getValue() === true) sendRecording_(row);
  }
}

/** 指定行の購入者へリンクを送信（送信済みならスキップ） */
function sendRecording_(row) {
  const sh = sheet_();
  if (sh.getRange(row, COL.sentAt).getValue()) return;

  const props = PropertiesService.getScriptProperties();
  const url = props.getProperty('ZOOM_URL');
  const pass = props.getProperty('ZOOM_PASSCODE');
  if (!url || !pass) {
    sh.getRange(row, COL.sentAt).setValue('エラー：ZOOM_URL / ZOOM_PASSCODE 未設定');
    return;
  }

  const name = sh.getRange(row, COL.name).getValue();
  const email = sh.getRange(row, COL.email).getValue();

  MailApp.sendEmail({
    to: email,
    name: SENDER_NAME,
    subject: '【録画のお届け】' + PRODUCT,
    body:
      name + ' 様\n\n' +
      'ご入金を確認いたしました。ありがとうございます。\n' +
      'セミナー録画は下記よりご視聴いただけます。\n\n' +
      '▼ 録画リンク\n' + url + '\n\n' +
      '▼ パスコード\n' + pass + '\n\n' +
      '※ パスコードはコピーして貼り付けてください（記号も含みます）。\n' +
      '※ リンクとパスコードはご本人さまのみのご利用とし、第三者への共有はご遠慮ください。\n\n' +
      SENDER_NAME,
  });
  sh.getRange(row, COL.sentAt).setValue(new Date());
}

/** 送信テスト：自分宛てに録画メールの文面を送る */
function testSendToMe() {
  const props = PropertiesService.getScriptProperties();
  MailApp.sendEmail(ownerEmail_(), '【テスト】録画お届けメール',
    '録画リンク：' + props.getProperty('ZOOM_URL') + '\nパスコード：' + props.getProperty('ZOOM_PASSCODE'));
}

function sheet_() {
  const ss = SpreadsheetApp.getActive();
  return ss.getSheetByName(SHEET_NAME) || ss.insertSheet(SHEET_NAME);
}
function ownerEmail_() {
  return PropertiesService.getScriptProperties().getProperty('OWNER_EMAIL') || Session.getEffectiveUser().getEmail();
}
function clean_(v) { return String(v || '').trim().slice(0, 500); }
function safe_(v) { return /^[=+\-@]/.test(v) ? "'" + v : v; } // 数式として解釈されるのを防ぐ
function ok_() { return ContentService.createTextOutput('OK'); }
