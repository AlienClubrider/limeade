"""OpenWorker team mode (Lead + workers on its Work board) for a timed eval, driven the only way it runs: its TUI.
usage: python3 -I openworker-team.py --work <dir> --messages <json [[text, gapSecs|null], ...]> --deadline <epoch ms>
       --log <pty log> -- <bots argv...>
The first message is the start prompt; each later one is typed into the TUI gapSecs after the one before
(the TUI queues it while the Lead works). It plays the operator: every "Allow this action?" (workspace prepare,
checkout, merge) and every worker's "Run shell command?" is allowed, for the session where offered, and counted. Ends when everything was said, the
screen has been still for --quiet seconds with no prompt open and no Work board card is still open (with --ow-home), or at the deadline. Prints one line
`@@RESULT {...}` with when each message was said (epoch ms) and how many prompts it answered."""
import argparse, fcntl, json, os, pty, re, select, signal, struct, sys, termios, time

ap = argparse.ArgumentParser()
ap.add_argument("--work", required=True)
ap.add_argument("--messages", required=True)
ap.add_argument("--deadline", type=float, required=True)
ap.add_argument("--log", required=True)
ap.add_argument("--quiet", type=float, default=60)
ap.add_argument("--ow-home", help="its OW_HOME: the run also waits for every Work board card to settle")
ap.add_argument("argv", nargs=argparse.REMAINDER)
a = ap.parse_args()
argv = a.argv[1:] if a.argv[:1] == ["--"] else a.argv
msgs = json.load(open(a.messages))
ANSI = re.compile(rb"\x1b\[[0-9;?]*[A-Za-z]")
now_ms = lambda: time.time() * 1000

DONE = {"done", "blocked", "cancelled", "canceled", "closed", "rejected", "failed"}
def board_busy():
    """Cards still being worked on (the screen goes quiet while workers work)."""
    if not a.ow_home:
        return []
    busy = []
    for root, _, files in os.walk(a.ow_home):
        if ".openworker" in root:
            continue
        for f in files:
            if f.startswith("work-board-") and f.endswith(".json"):
                try:
                    items = json.load(open(os.path.join(root, f))).get("items", [])
                except Exception:
                    continue
                busy += [f"{i.get('id')}:{i.get('status')}" for i in items if i.get("status") not in DONE]
    return busy

sent = [now_ms()]
pid, fd = pty.fork()
if pid == 0:
    os.chdir(a.work)
    os.environ["TERM"] = "xterm-256color"
    os.execvp(argv[0], argv + [msgs[0][0]])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack("HHHH", 50, 160, 0, 0))
last = time.time(); seen = b""; answered = 0; approvals = []; questions = []; nxt = 1; last_board = 0.0; how = "deadline"
with open(a.log, "wb") as log:
    while now_ms() < a.deadline:
        r, _, _ = select.select([fd], [], [], 0.5)
        if fd in r:
            try:
                data = os.read(fd, 65536)
            except OSError:
                how = "exited"; break
            if not data:
                how = "exited"; break
            log.write(data); log.flush(); last = time.time(); seen += data
        vis = ANSI.sub(b"", seen)
        # Any approval menu (the Lead's "Allow this action?", a worker's "Run shell command?") ends with this footer.
        # A question to the user (a worker's or the Lead's "Ask" menu) ends with "Enter to answer"; nobody is
        # there to think about it, so it gets its first choice, and it counts as a question.
        ia = max(vis.rfind(b"Enter to confirm"), vis.rfind(b"Enter to answer"))
        im = vis.rfind(b"Enter to queue a message")
        prompt_open = ia > im and ia > answered
        if prompt_open and time.time() - last > 1.0:
            menu = vis[max(0, ia - 900):ia + 300]
            is_q = vis.startswith(b"Enter to answer", ia)
            m = re.findall(rb"(\d)\. Allow[^\n]*?for this session", menu)
            key = b"1" if is_q or not m else m[-1]
            if is_q:
                questions.append(menu[-600:].decode("utf8", "replace").replace("\n", " ")[:400])
            else:
                approvals.append(key.decode() + " " + menu[-500:].decode("utf8", "replace").replace("\n", " ")[:300])
            os.write(fd, key); time.sleep(0.4); os.write(fd, b"\r")
            # Let the menu's own redraws land, so they aren't taken for a new prompt.
            t0 = time.time()
            while time.time() - t0 < 1.5:
                rr, _, _ = select.select([fd], [], [], 0.2)
                if fd in rr:
                    try:
                        data = os.read(fd, 65536)
                    except OSError:
                        break
                    log.write(data); seen += data
            v2 = ANSI.sub(b"", seen)
            answered = max(v2.rfind(b"Enter to confirm"), v2.rfind(b"Enter to answer"))
            last = time.time()
            continue
        if nxt < len(msgs) and now_ms() >= sent[-1] + (msgs[nxt][1] or 0) * 1000:
            if prompt_open:
                continue  # never type into an open prompt; it's answered first
            text = msgs[nxt][0].encode()
            os.write(fd, text); time.sleep(0.3); os.write(fd, b"\r")
            sent.append(now_ms()); nxt += 1; last = time.time()
            continue
        if nxt >= len(msgs) and not prompt_open and time.time() - last > a.quiet:
            if time.time() - last_board < 5:
                continue
            last_board = time.time()
            if not board_busy():
                how = "quiet"; break
    for sig in (signal.SIGINT, signal.SIGINT, signal.SIGTERM, signal.SIGKILL):
        try:
            os.kill(pid, sig)
        except ProcessLookupError:
            break
        t = time.time()
        while time.time() - t < 4:
            try:
                if os.waitpid(pid, os.WNOHANG)[0]:
                    break
            except ChildProcessError:
                break
            try:
                log.write(os.read(fd, 65536))
            except OSError:
                pass
            time.sleep(0.2)
print("@@RESULT " + json.dumps({"sent": sent, "how": how, "approvals": approvals, "questions": questions, "openCards": board_busy()}))
