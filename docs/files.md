# File transfers

Files go into the guest with the *upload* button at the top right of the VM page, or by dropping them anywhere on it, and land in `~/work`, where they survive a reload (see [The persistent disk](persistent-disk.md)). They come out with the guest's `download` command, which takes files from anywhere and has the browser save them:

```bash
download work/notes.txt
```

An upload never replaces a file: if the name is taken, it's stored as `notes-1.txt`. A download waits until the page has the whole file, then prints `sent to your browser`, or why it couldn't; Ctrl-C cancels it. Uploads can be up to 256 MiB (the size of the disk) and downloads up to 512 MiB, since the page holds the whole file in memory. Directories aren't transferred; make a tar of them first.

## The port

The page and the guest's `strata-files` service (`images/debian/files/`) talk over port 1 of a virtio console (`virtio_console` in `v86MachineOptions()`), `/dev/virtio-ports/virtio-1` in the guest. It's binary-safe, much faster than a serial port, and leaves the [control port](control-service.md) to lines that shouldn't wait for it. The device is part of the saved state.

v86 tells the guest that all four of the device's ports are consoles. Linux gives a console port a tty (`/dev/hvcN`) and refuses to open it as a plain port (`ENXIO`), and uploads through the tty stalled when we tried it. So `plainConsolePorts()` (`src/files.ts`) drops that message for every port but 0, by wrapping a method of v86's device. The guest asks while it boots, so both the state build and the page call it on `emulator-loaded`; `pnpm build:state` fails if v86 changes so that it can't. Nothing uses port 0, and no getty starts on it.

Always use the name under `/dev/virtio-ports/`: the device number in `/dev/vportNp1` depends on the other virtio devices (it was 2 when this was written).

## Flow control

The guest's side of things needs none: v86 takes what the guest writes straight away. The page's does. v86 delivers a message only if the guest has a receive buffer posted, and **silently drops** it if not; one that's longer than the buffer is cut off. Linux posts 16 buffers of 4 KiB, and each message takes a whole buffer, whatever its size. So the page sends one frame per message, at most 4096 bytes long, and the service acknowledges every frame it has dealt with; the page keeps at most 12 unacknowledged (`WINDOW`). It's the number of messages that counts, not bytes: with more than 16 outstanding, even 64-byte messages were lost.

Measured in Node on an Apple Silicon Mac (16 MiB out of the guest, 8 MiB in), with nothing but a reader or writer in the guest:

| Direction | Throughput |
| --- | --- |
| Guest to page, 4 to 32 KiB writes | 51 to 113 MiB/s |
| Page to guest, 4 KiB messages, 12 unacknowledged | 33 MiB/s |

Real transfers are slower, since the guest also hashes what it moves with `sha256sum` (about 14 MiB/s on its own; `perl-base`, which the service is written for, has no `Digest::SHA`) and reads or writes the disk. In Chromium on the same Mac, a 100 MiB file took 36 s to upload to `~/work` and 17 s to download.

## The protocol

Frames are a length, a type, a transfer ID and a payload, listed at the top of `strata-files`. Both ends hash each file, and the last frame of a transfer carries the sender's SHA-256: a file that doesn't match is refused.

- **Starting:** the state is saved with the service reading its port, so after a restore the page says hello, with a random number, until the service answers with the same number. On a cold boot it must not send anything until the guest's driver is up (v86 would look for buffers in memory that isn't a queue), so it waits for the service to announce itself, and says hello then. A hello makes both ends forget every transfer and start counting acknowledgements from zero, so the same exchange recovers from the service restarting.
- **Uploads** are written to a hidden file in `~/work`, checked, flushed, and given their name with `link()`, which fails rather than replace another file. If the page goes away halfway, the next upload clears up the hidden file. The button appears once the guest has answered `disk up`, so a file never lands in the directory underneath the disk.
- **Downloads** start in the guest: `download` sends the path to the service over `/run/strata-files.sock` and waits. The service streams the file, the page checks it and has the browser save it, and answers.

`tests/unit/strata-files.test.ts` runs the service and the command on the host against the page's own code.
