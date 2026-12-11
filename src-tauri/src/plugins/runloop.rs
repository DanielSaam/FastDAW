//! Linux: Ereignisschleife für Plugin-Editoren unter X11 (VST3 IRunLoop). Die Plugins melden
//! Dateideskriptoren (ihre X11-Verbindung) und Timer an; der Takt im Haupt-Thread (tick_all)
//! fragt sie ab und ruft die Plugins zurück.

use std::sync::Mutex;
use std::time::{Duration, Instant};

use vst3::Steinberg::Linux::{FileDescriptor, IEventHandler, IEventHandlerTrait, ITimerHandler, ITimerHandlerTrait, TimerInterval};
use vst3::Steinberg::{kInvalidArgument, kResultOk, tresult};
use vst3::{ComPtr, ComRef};

struct Timer {
    handler: ComPtr<ITimerHandler>,
    period: Duration,
    due: Instant,
}

#[derive(Default)]
struct Loop {
    fds: Vec<(ComPtr<IEventHandler>, FileDescriptor)>,
    timers: Vec<Timer>,
}

static LOOP: Mutex<Loop> = Mutex::new(Loop {
    fds: Vec::new(),
    timers: Vec::new(),
});

pub unsafe fn register_fd(handler: *mut IEventHandler, fd: FileDescriptor) -> tresult {
    // Eigene Referenz halten (der Zeiger ist nur geliehen)
    let Some(h) = ComRef::from_raw(handler).map(|r| r.to_com_ptr()) else {
        return kInvalidArgument;
    };
    if let Ok(mut l) = LOOP.lock() {
        l.fds.push((h, fd));
    }
    kResultOk
}

pub unsafe fn unregister_fd(handler: *mut IEventHandler) -> tresult {
    let removed: Vec<_> = match LOOP.lock() {
        Ok(mut l) => {
            let (gone, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut l.fds).into_iter().partition(|(h, _)| h.as_ptr() == handler);
            l.fds = keep;
            gone
        }
        Err(_) => vec![],
    };
    // Freigeben außerhalb der Sperre (das Plugin könnte sich dabei wieder melden)
    drop(removed);
    kResultOk
}

pub unsafe fn register_timer(handler: *mut ITimerHandler, ms: TimerInterval) -> tresult {
    // Eigene Referenz halten (der Zeiger ist nur geliehen)
    let Some(h) = ComRef::from_raw(handler).map(|r| r.to_com_ptr()) else {
        return kInvalidArgument;
    };
    let period = Duration::from_millis(ms.max(10));
    if let Ok(mut l) = LOOP.lock() {
        l.timers.push(Timer {
            handler: h,
            period,
            due: Instant::now() + period,
        });
    }
    kResultOk
}

pub unsafe fn unregister_timer(handler: *mut ITimerHandler) -> tresult {
    let removed: Vec<_> = match LOOP.lock() {
        Ok(mut l) => {
            let (gone, keep): (Vec<_>, Vec<_>) = std::mem::take(&mut l.timers).into_iter().partition(|t| t.handler.as_ptr() == handler);
            l.timers = keep;
            gone
        }
        Err(_) => vec![],
    };
    drop(removed);
    kResultOk
}

/// Ist der Deskriptor bereit? Bits: 1 = lesbar, 2 = schreibbar, 4 = Fehler
pub fn poll_fd(fd: i32, read: bool, write: bool) -> u32 {
    let mut events = 0;
    if read {
        events |= libc::POLLIN;
    }
    if write {
        events |= libc::POLLOUT;
    }
    let mut p = libc::pollfd { fd, events, revents: 0 };
    let n = unsafe { libc::poll(&mut p, 1, 0) };
    if n <= 0 {
        return 0;
    }
    let mut out = 0;
    if p.revents & libc::POLLIN != 0 {
        out |= 1;
    }
    if p.revents & libc::POLLOUT != 0 {
        out |= 2;
    }
    if p.revents & (libc::POLLERR | libc::POLLHUP) != 0 {
        out |= 4;
    }
    out
}

/// Im Haupt-Thread: bereite Deskriptoren und fällige Timer bedienen
pub fn tick() {
    let now = Instant::now();
    let (fds, timers) = match LOOP.lock() {
        Ok(mut l) => {
            let fds: Vec<_> = l.fds.iter().map(|(h, fd)| (h.clone(), *fd)).collect();
            let timers: Vec<_> = l
                .timers
                .iter_mut()
                .filter(|t| t.due <= now)
                .map(|t| {
                    t.due = now + t.period;
                    t.handler.clone()
                })
                .collect();
            (fds, timers)
        }
        Err(_) => return,
    };
    for (h, fd) in fds {
        if poll_fd(fd, true, false) != 0 {
            unsafe { h.onFDIsSet(fd) };
        }
    }
    for t in timers {
        unsafe { t.onTimer() };
    }
}
