/* Runs on every web view, however old (so: plain old JavaScript). If the app's own code could not start,
   the phone's "Android System WebView" is out of date; say so and offer the fix. */
if (!window.FF) {
  window.FF = { reply: function () {}, event: function () {}, back: function () { return false } }
  document.getElementById('root').innerHTML = '<div class="gate"><section class="auth"><div class="card"><h1>One quick update first</h1>' +
    '<p>FastFlare Mail needs a newer version of Android System WebView, a free part of your phone that comes from the Play Store.</p>' +
    '<button class="primary" id="fix">Open Play Store</button></div></section></div>'
  document.getElementById('fix').onclick = function () {
    window.Native.call(0, 'openUrl', JSON.stringify({ url: 'https://play.google.com/store/apps/details?id=com.google.android.webview' }))
  }
}
(function () {
  var row = document.createElement('div')
  row.style.cssText = 'position:absolute;visibility:hidden;display:flex;flex-direction:column;row-gap:1px'
  row.appendChild(document.createElement('div')); row.appendChild(document.createElement('div'))
  document.body.appendChild(row)
  if (row.scrollHeight !== 1) document.documentElement.className += ' nogap'
  document.body.removeChild(row)
})()
