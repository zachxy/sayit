"""Limits on how often the app may call Claude and Azure, to protect the owner's quota and spending."""
import json
import math
import os
import threading
import time
from collections import deque
from datetime import date

# kind: (what to call it, setting in .env, per minute, per day)
DEFAULTS = {
    "claude": ("Claude requests", "LIMIT_CLAUDE", 30, 200),
    # Voices and scoring share this. Azure's free tier refuses both after about 20 requests in a minute.
    "azure": ("Azure requests", "LIMIT_AZURE", 18, 1000),
}


class LimitReached(Exception):
    def __init__(self, message, wait):
        super().__init__(message)
        self.message, self.wait = message, wait


class Limits:
    def __init__(self, path, clock=time.monotonic, today=lambda: date.today().isoformat()):
        self.path, self.clock, self.today = path, clock, today
        self.lock = threading.Lock()
        self.recent = {kind: deque() for kind in DEFAULTS}
        self.day, self.used = today(), {}
        try:  # Daily totals survive a restart.
            saved = json.loads(path.read_text())
            if saved["day"] == self.day:
                self.used = {k: int(v) for k, v in saved["used"].items()}
        except (OSError, ValueError, KeyError, TypeError, AttributeError):
            pass

    @staticmethod
    def allowed(kind):
        """The limits for one kind. LIMIT_CLAUDE=10/200 in .env means 10 a minute and 200 a day."""
        name, setting, minute, day = DEFAULTS[kind]
        try:
            minute, day = (max(1, int(n)) for n in os.environ.get(setting, "").split("/"))
        except ValueError:
            pass
        return name, minute, day

    def take(self, kind, count=1, person=None, early=False):
        """Use up `count` requests, or raise LimitReached and use none.

        Early requests are made while someone is still typing. They may use only half of each limit,
        so there is always room for the requests people ask for.
        """
        name, minute, day = self.allowed(kind)
        if early:
            minute, day = minute // 2, day // 2
        with self.lock:
            now, recent = self.clock(), self.recent[kind]
            if self.today() != self.day:
                self.day, self.used = self.today(), {}
            while recent and recent[0] <= now - 60:
                recent.popleft()
            if self.used.get(kind, 0) + count > day:
                raise LimitReached(f"Today's limit of {day} {name} is used up. It starts again at midnight.", 3600)
            # A single request bigger than the whole limit is let through when nothing else is running.
            over = len(recent) + count - minute
            if recent and over > 0:
                wait = max(1, math.ceil(recent[min(over, len(recent)) - 1] + 60 - now))
                raise LimitReached(f"The app is pausing so it does not go over its limit. Try again in {wait} second{'s' * (wait != 1)}.", wait)
            recent.extend([now] * count)
            self.used[kind] = self.used.get(kind, 0) + count
            try:
                self.path.write_text(json.dumps({"day": self.day, "used": self.used}))
            except OSError:
                pass  # The limits still work until the app restarts.


# On a shared website one person may use only part of the total: per minute, per day.
PER_PERSON = {"claude": (12, 60), "azure": (14, 250)}


class WebsiteLimits:
    """Limits for each person and for everyone, kept in memory, so no database is needed.

    Vercel may run several copies of the app or restart it, and each copy counts from zero. These limits
    slow people down but are not exact. The firewall rule and the spending limits in README.md are the backstop.
    """

    def __init__(self, clock=time.time):
        self.clock, self.lock, self.counts = clock, threading.Lock(), {}

    def take(self, kind, count=1, person="unknown", early=False):
        name, minute, day = Limits.allowed(kind)
        own_minute, own_day = PER_PERSON[kind]
        now = int(self.clock())
        this_minute, today = ("minute", now // 60), ("day", now // 86400)
        wait = 60 - now % 60
        soon = f"Try again in {wait} second{'s' * (wait != 1)}."
        checks = [
            ((this_minute, kind, person), own_minute, f"You are going fast. {soon}", wait),
            ((today, kind, person), own_day, "You have used all your tries for today. Come back tomorrow.", 3600),
            ((this_minute, kind, None), minute, f"Many people are using the app. {soon}", wait),
            ((today, kind, None), day, "The app has reached its limit for today. Come back tomorrow.", 3600),
        ]
        with self.lock:
            self.counts = {k: v for k, v in self.counts.items() if k[0] in (this_minute, today)}
            for key, limit, message, pause in checks:
                if self.counts.get(key, 0) + count > (limit // 2 if early else limit):
                    raise LimitReached(message, pause)
            for key, *_ in checks:
                self.counts[key] = self.counts.get(key, 0) + count
