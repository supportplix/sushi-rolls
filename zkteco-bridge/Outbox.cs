using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading;

namespace SushiRolls.ZkTeco
{
    public sealed class OutboxEntry
    {
        public string EventId { get; set; }
        public string PayloadHash { get; set; }
        public AttendanceEvent Payload { get; set; }
        public DateTime CreatedAt { get; set; }
        public bool Synced { get; set; }

        public string ToJson()
        {
            return "{" +
                "\"event_id\":" + Json.Escape(EventId) + "," +
                "\"payload_hash\":" + Json.Escape(PayloadHash) + "," +
                "\"payload\":{" +
                    "\"device_user_id\":" + Json.Escape(Payload.DeviceUserId) + "," +
                    "\"verify_mode\":" + Json.Number(Payload.VerifyMode) + "," +
                    "\"raw_state\":" + Json.Number(Payload.RawState) + "," +
                    "\"year\":" + Json.Number(Payload.Year) + "," +
                    "\"month\":" + Json.Number(Payload.Month) + "," +
                    "\"day\":" + Json.Number(Payload.Day) + "," +
                    "\"hour\":" + Json.Number(Payload.Hour) + "," +
                    "\"minute\":" + Json.Number(Payload.Minute) + "," +
                    "\"second\":" + Json.Number(Payload.Second) + "," +
                    "\"work_code\":" + Json.Number(Payload.WorkCode) + "}," +
                "\"created_at\":" + Json.Escape(CreatedAt.ToString("o", System.Globalization.CultureInfo.InvariantCulture)) + "," +
                "\"synced\":" + Json.Bool(Synced) + "}";
        }
    }

    public sealed class Outbox : IDisposable
    {
        public const string DefaultDirectory = @"C:\ProgramData\SUSHI ROLLS\zkteco";
        private const string FileName = "outbox.json";
        // Bounds the file (and therefore every full-file rewrite) under a long
        // Supabase outage. Oldest synced entries go first; if the pending
        // backlog itself exceeds the cap the oldest pending entries are dropped
        // with a diagnostic so the outbox cannot grow without limit.
        private const int MaxRetainedEntries = 5000;
        private readonly object sync = new object();
        private readonly string filePath;
        private readonly Mutex fileMutex;
        private bool disposed;

        public Outbox() : this(Path.Combine(DefaultDirectory, FileName)) { }

        public Outbox(string filePath)
        {
            if (String.IsNullOrWhiteSpace(filePath)) throw new ArgumentException("outbox path is required", "filePath");
            this.filePath = Path.GetFullPath(filePath);
            var directory = Path.GetDirectoryName(this.filePath);
            if (String.IsNullOrEmpty(directory)) throw new ArgumentException("outbox path has no directory", "filePath");
            Directory.CreateDirectory(directory);
            fileMutex = new Mutex(false, @"Global\SushiRolls.ZkTeco.Outbox." + Convert.ToBase64String(Encoding.UTF8.GetBytes(directory.ToUpperInvariant())).Replace('/', '_').Replace('+', '-'));
            CleanupTemporaryFiles();
        }

        public string FilePath { get { return filePath; } }

        public OutboxEntry Append(AttendanceEvent attendanceEvent, string deviceSerial)
        {
            if (attendanceEvent == null) throw new ArgumentNullException("attendanceEvent");
            var hash = EventHash.For(attendanceEvent, deviceSerial);
            lock (sync)
            {
                CheckDisposed();
                return WithFileLock(() =>
                {
                    var entries = new List<OutboxEntry>(ReadAllCore());
                    foreach (var entry in entries)
                    {
                        if (String.Equals(entry.PayloadHash, hash, StringComparison.Ordinal)) return entry;
                    }
                    var added = new OutboxEntry
                    {
                        EventId = Guid.NewGuid().ToString("N"),
                        PayloadHash = hash,
                        Payload = attendanceEvent,
                        CreatedAt = DateTime.UtcNow,
                        Synced = false
                    };
                    entries.Add(added);
                    ApplyRetention(entries);
                    WriteAtomic(OutboxJson.WriteArray(entries));
                    return added;
                });
            }
        }

        /// <summary>
        /// Persists a whole drained batch in ONE atomic file write. ReadNewAttendance
        /// consumes the terminal log, so callers must not lose events between
        /// per-item writes: a single write keeps the drained batch indivisible and
        /// keeps the retry idempotent (payload hashes dedupe).
        /// </summary>
        public IReadOnlyList<OutboxEntry> AppendRange(IList<AttendanceEvent> attendanceEvents, string deviceSerial)
        {
            if (attendanceEvents == null) throw new ArgumentNullException("attendanceEvents");
            if (attendanceEvents.Count == 0) return new OutboxEntry[0];
            var hashes = new string[attendanceEvents.Count];
            for (var i = 0; i < attendanceEvents.Count; i++)
            {
                if (attendanceEvents[i] == null) throw new ArgumentException("attendance events cannot contain null", "attendanceEvents");
                hashes[i] = EventHash.For(attendanceEvents[i], deviceSerial);
            }
            lock (sync)
            {
                CheckDisposed();
                return WithFileLock(() =>
                {
                    var entries = new List<OutboxEntry>(ReadAllCore());
                    var known = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var entry in entries) known.Add(entry.PayloadHash);
                    var added = new List<OutboxEntry>();
                    for (var i = 0; i < attendanceEvents.Count; i++)
                    {
                        if (known.Contains(hashes[i])) continue;
                        var entry = new OutboxEntry
                        {
                            EventId = Guid.NewGuid().ToString("N"),
                            PayloadHash = hashes[i],
                            Payload = attendanceEvents[i],
                            CreatedAt = DateTime.UtcNow,
                            Synced = false
                        };
                        entries.Add(entry);
                        known.Add(hashes[i]);
                        added.Add(entry);
                    }
                    if (added.Count > 0)
                    {
                        ApplyRetention(entries);
                        WriteAtomic(OutboxJson.WriteArray(entries));
                    }
                    return (IReadOnlyList<OutboxEntry>)added;
                });
            }
        }

        public IReadOnlyList<OutboxEntry> ReadPending()
        {
            lock (sync)
            {
                CheckDisposed();
                return WithFileLock(() =>
                {
                    var pending = new List<OutboxEntry>();
                    foreach (var entry in ReadAllCore())
                    {
                        if (!entry.Synced) pending.Add(entry);
                    }
                    return (IReadOnlyList<OutboxEntry>)pending;
                });
            }
        }

        public bool MarkSynced(string eventId)
        {
            if (String.IsNullOrWhiteSpace(eventId)) throw new ArgumentException("event ID is required", "eventId");
            return MarkSyncedRange(new[] { eventId }) == 1;
        }

        /// <summary>Marks many events synced in one atomic file write.</summary>
        public int MarkSyncedRange(IEnumerable<string> eventIds)
        {
            if (eventIds == null) throw new ArgumentNullException("eventIds");
            var ids = new HashSet<string>(eventIds, StringComparer.Ordinal);
            if (ids.Count == 0) return 0;
            lock (sync)
            {
                CheckDisposed();
                return WithFileLock(() =>
                {
                    var entries = new List<OutboxEntry>(ReadAllCore());
                    var marked = 0;
                    foreach (var entry in entries)
                    {
                        if (entry.Synced || !ids.Contains(entry.EventId)) continue;
                        entry.Synced = true;
                        marked++;
                    }
                    if (marked > 0) WriteAtomic(OutboxJson.WriteArray(entries));
                    return marked;
                });
            }
        }

        public IReadOnlyList<OutboxEntry> ReadAll()
        {
            lock (sync)
            {
                CheckDisposed();
                return WithFileLock(() => ReadAllCore());
            }
        }

        public void Flush()
        {
            lock (sync)
            {
                CheckDisposed();
                WithFileLock(() =>
                {
                    if (File.Exists(filePath))
                    {
                        using (var stream = new FileStream(filePath, FileMode.Open, FileAccess.Write, FileShare.ReadWrite))
                        {
                            stream.Flush(true);
                        }
                    }
                    return true;
                });
            }
        }

        public void Compact()
        {
            lock (sync)
            {
                CheckDisposed();
                WithFileLock(() =>
                {
                    var all = ReadAllCore();
                    var retained = new List<OutboxEntry>();
                    var hashes = new HashSet<string>(StringComparer.Ordinal);
                    foreach (var entry in all)
                    {
                        if (!entry.Synced && hashes.Add(entry.PayloadHash)) retained.Add(entry);
                    }
                    var truncated = ApplyRetention(retained);
                    // The sync loop calls this every few seconds. If every entry
                    // was already pending and unique, the retained set is exactly
                    // what is on disk: do not rewrite (and churn) the file at all.
                    if (!truncated && retained.Count == all.Count) return true;
                    WriteAtomic(OutboxJson.WriteArray(retained));
                    return true;
                });
            }
        }

        public void Dispose()
        {
            lock (sync)
            {
                if (disposed) return;
                disposed = true;
                fileMutex.Dispose();
            }
        }

        private T WithFileLock<T>(Func<T> action)
        {
            var ownsMutex = false;
            try
            {
                try
                {
                    ownsMutex = fileMutex.WaitOne(TimeSpan.FromSeconds(10), false);
                    if (!ownsMutex) throw new TimeoutException("timed out waiting for the outbox file lock");
                }
                catch (AbandonedMutexException) { ownsMutex = true; }
                return action();
            }
            finally
            {
                if (ownsMutex) fileMutex.ReleaseMutex();
            }
        }

        private IReadOnlyList<OutboxEntry> ReadAllCore()
        {
            if (!File.Exists(filePath)) return new OutboxEntry[0];
            using (var stream = new FileStream(filePath, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
            using (var reader = new StreamReader(stream, Encoding.UTF8, true))
            {
                return OutboxJson.ReadArray(reader.ReadToEnd());
            }
        }

        private void WriteAtomic(string json)
        {
            var tempPath = filePath + "." + Guid.NewGuid().ToString("N") + ".tmp";
            try
            {
                using (var stream = new FileStream(tempPath, FileMode.CreateNew, FileAccess.Write, FileShare.None))
                {
                    var bytes = new UTF8Encoding(false).GetBytes(json);
                    stream.Write(bytes, 0, bytes.Length);
                    stream.Flush(true);
                }
                if (File.Exists(filePath)) File.Replace(tempPath, filePath, null);
                else File.Move(tempPath, filePath);
            }
            finally
            {
                if (File.Exists(tempPath)) File.Delete(tempPath);
            }
        }

        private void CleanupTemporaryFiles()
        {
            var directory = Path.GetDirectoryName(filePath);
            foreach (var path in Directory.GetFiles(directory, Path.GetFileName(filePath) + ".*.tmp", SearchOption.TopDirectoryOnly))
            {
                try
                {
                    // Never delete a temp file another bridge instance is still
                    // writing; only stale leftovers from a crashed write are ours
                    // to remove.
                    if (DateTime.UtcNow - File.GetLastWriteTimeUtc(path) < TimeSpan.FromMinutes(10)) continue;
                    File.Delete(path);
                }
                catch (IOException) { }
                catch (UnauthorizedAccessException) { }
            }
        }

        /// <summary>
        /// Keeps the persisted outbox bounded. Already-synced entries are the
        /// cheapest to forget; only if those are not enough do we sacrifice the
        /// oldest pending events, and that is always reported.
        /// </summary>
        private static bool ApplyRetention(List<OutboxEntry> entries)
        {
            if (entries.Count <= MaxRetainedEntries) return false;
            var excess = entries.Count - MaxRetainedEntries;
            var droppedSynced = 0;
            for (var i = 0; i < entries.Count && droppedSynced < excess;)
            {
                if (entries[i].Synced) { entries.RemoveAt(i); droppedSynced++; }
                else i++;
            }
            var droppedPending = 0;
            while (droppedSynced + droppedPending < excess && entries.Count > 0)
            {
                entries.RemoveAt(0);
                droppedPending++;
            }
            var dropped = droppedSynced + droppedPending;
            if (dropped > 0)
            {
                LogDiagnostic("outbox retention cap " + MaxRetainedEntries + " exceeded: dropped " +
                    dropped + " oldest entries (" + droppedSynced + " synced, " + droppedPending + " pending)");
            }
            return dropped > 0;
        }

        private static void LogDiagnostic(string message)
        {
            try { Console.Error.WriteLine("[zkteco] " + message); }
            catch (Exception) { }
        }

        private void CheckDisposed()
        {
            if (disposed) throw new ObjectDisposedException("Outbox");
        }
    }
}
