"""Disposable Chromium authenticator and local TLS proxy. Run from platform/ with Playwright."""
import os, subprocess, tempfile, pathlib, json
from playwright.sync_api import sync_playwright
from contextlib import contextmanager
from pathlib import Path
@contextmanager
def test_server():
    with tempfile.TemporaryDirectory() as tmp:
        subprocess.run(['openssl','req','-x509','-newkey','rsa:2048','-nodes','-days','1','-keyout',tmp+'/k','-out',tmp+'/c','-subj','/CN=localhost','-addext','subjectAltName=DNS:localhost'],capture_output=True,check=True)
        with subprocess.Popen(['node','test/fixture.mjs',tmp],stdin=subprocess.PIPE,stdout=subprocess.PIPE,text=True) as proc:
            try:
                port,invite=proc.stdout.readline().strip().split()
                yield proc,'https://localhost:'+port,invite
            finally:
                proc.terminate()
with test_server() as (server,url,invite), sync_playwright() as p:
    browser=p.chromium.launch(executable_path=os.getenv('CHROMIUM_PATH'))
    page=browser.new_page(ignore_https_errors=True)
    page.set_default_timeout(5000)
    cdp=page.context.new_cdp_session(page)
    cdp.send('WebAuthn.enable')
    device=cdp.send('WebAuthn.addVirtualAuthenticator',{'options':{'protocol':'ctap2','transport':'internal','hasResidentKey':True,'hasUserVerification':True,'isUserVerified':True,'automaticPresenceSimulation':True}})
    page.goto(url)
    page.click('summary')
    page.fill('#invite',invite)
    page.click('#enrol')
    page.get_by_text('Pending approval',exact=False).wait_for()
    fingerprint=page.locator('#notice').inner_text().split()[-1]
    page.click('#enter')
    page.get_by_text('Access denied',exact=False).wait_for()
    server.stdin.write(fingerprint+'\n');server.stdin.flush()
    assert server.stdout.readline().strip()=='ok'
    page.click('#enter')
    page.get_by_text('Platform overview').wait_for()
    assert page.locator('#console').is_visible()
    cookie=next(c for c in page.context.cookies() if c['name']=='__Host-staff')
    assert cookie['httpOnly'] and cookie['secure'] and cookie['sameSite']=='Strict'
    page.get_by_role('button',name='Subaccounts',exact=True).click()
    page.get_by_text('Demo brand').wait_for()
    with page.expect_response('**/review') as r:
        page.locator('select').select_option('check-billing')
    assert r.value.status==200
    page.get_by_role('button',name='Audit').click()
    page.get_by_text('flag.clear.check-billing').wait_for()
    page.get_by_role('button',name='Usage & GST').click()
    page.get_by_text('Usage status').wait_for()
    page.click('#leave')
    page.get_by_text('Signed out.',exact=True).wait_for()
    assert not any(c['name']=='__Host-staff' for c in page.context.cookies())
    browser.close()
    print('PASS WebAuthn enrolment, pending denial, CLI approval, verified sign-in, cookie, review, audit, tax report, logout')
