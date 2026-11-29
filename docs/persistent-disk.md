# The persistent disk

The guest has one disk, v86's `hda` (`/dev/sda` in the guest): 256 MiB, ext4 with no partition table, mounted at `/root/work` (`~/work`). Its contents are stored in the browser's IndexedDB, in a database called `strata-disk` for this site only, so files there are still there on the next visit, in this browser. Nothing leaves the browser by itself: there's no syncing between browsers or devices, but files can be [uploaded and downloaded](files.md). Clearing the site's data in the browser erases it.

## How it's stored

`GuestDisk` (`src/disk.ts`) is the buffer v86 reads and writes. It holds the whole disk in memory as 64 KiB blocks, loaded from the database when the page opens; blocks that were never written, or are all zeros again, read as zeros and take no space, so a new disk costs nothing and formatting it stores about 0.4 MiB. Writes are acknowledged to the guest at once and written behind: one `readwrite` transaction (with strict durability) for every block changed in the last second, and again whenever the page is hidden or closed (`visibilitychange`, `pagehide`). A block only counts as stored once its transaction has committed; if one fails (out of quota, say), the page says so in the top bar and tries again five seconds later. A `meta` record holds the format version, disk size and block size, and a disk made for different ones is refused rather than reused; reset it to start again.

## How full it is

The page shows how much of the disk files take up, and how much they can: 231 MiB, since ext4's own structures (its journal, mostly) and the 2% Linux holds back take the rest. `ext4Usage()` (`src/ext4.ts`) reads that from the group descriptors in the disk's buffer, so it costs the guest nothing, agrees with `df` there, and is as recent as the guest's last write-back. What's stored is something else: it includes ext4's overhead, and the blocks of deleted files, since the guest has no way to discard them.

## The data-loss window

v86 doesn't pass the guest's cache flushes to the buffer (its ATA `FLUSH CACHE` only raises an interrupt), so a guest `sync` or `fsync` can't wait for IndexedDB. Instead, the guest mounts the disk with `commit=1` and writes dirty pages back after a second (`vm.dirty_expire_centisecs` and `dirty_writeback_centisecs` set to 100), and the page commits a second after that. So something written in the last two or three seconds before the tab is closed or crashes may be lost; ext4's journal keeps the filesystem itself consistent, and `e2fsck -p` runs before every mount.

## One tab at a time

Two tabs writing to one disk would corrupt it, so the page takes a Web Lock (`strata-disk`, `ifAvailable`) before it opens the database, and holds it until the tab closes. A second tab gets a blank disk that lives only in memory, and says why at the top of the page. So does a page that can't open IndexedDB at all (some private modes, blocked storage, an `open()` that hangs for 5 s), or a browser without Web Locks: the guest still boots, `~/work` works for that visit, and the welcome says the files won't be kept. Another tab upgrading or deleting the database makes this one let go of it and say so, rather than block it.

## Resetting it

The *Reset ~/work* button in the disk's popover, at the top right of the VM page, asks for confirmation, deletes the database and reloads, and the guest formats a new disk. Only the tab holding the disk can reset it.

## Saved states

The guest kernel only finds disks that were there when it booted, so `build:state` attaches a blank, memory-only disk of the same size (through `v86MachineOptions()`, which the page uses too, and which refuses a disk of another size), checks the guest found it at `/dev/sda` and that nothing has it mounted, and records its size in `state.json`. A state built with another disk size, or none, isn't restored. `GuestDisk.get_state()` saves nothing of the disk, and its `set_state()` ignores what it's given, so restoring the state never replaces what's stored. With a disk attached, v86 puts it first in the BIOS boot order, which doesn't matter here: the kernel is loaded from the 9p filesystem, not booted by the BIOS.

## Mounting it

Once the clock is set, the page sends `disk up` to [`strata-control`](control-service.md), before `net up`. It flushes the disk's buffers (after a restore, the guest may still have cached blocks of the blank disk the state was built with), and looks at it with `blkid -p`: an ext4 filesystem is checked with `e2fsck -p` and mounted; a disk with no filesystem and nothing but zeros in its first MiB is formatted with `mkfs.ext4` first; anything else is left alone and the answer is `disk failed`. It answers `disk ok` or `disk failed`, and just `disk ok` if the disk is already mounted. The state is saved with the tools this runs, and the ext4 module, already loaded, so mounting takes about a second and a half after a restore, and about two the first time (with the format). The prompt doesn't wait for it, so a command typed in that moment sees the empty `/root/work` underneath. The kernel finds v86's PIIX3 IDE controller through `ata_piix`, which udev loads from the root filesystem, so the initramfs doesn't need it.

## Eviction

Browsers may evict an origin's IndexedDB under storage pressure. After the first write is stored, the page asks for persistent storage (`navigator.storage.persist()`; Firefox asks the user, Chrome decides by itself).
