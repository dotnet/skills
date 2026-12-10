using System;
using Xunit;

namespace MyApp.Tests;

public sealed class DbFixture : IDisposable
{
    private static DbFixture? s_observedFixture;
    private int _activeUsers;
    private bool _disposed;

    public string Connection { get; } = "memory";

    public async Task ProbeConnectionAsync()
    {
        var previous = Interlocked.CompareExchange(ref s_observedFixture, this, null);
        if (previous is not null && !ReferenceEquals(previous, this))
            throw new InvalidOperationException("Database classes used different fixtures.");

        if (_disposed)
            throw new ObjectDisposedException(nameof(DbFixture));

        var activeUsers = Interlocked.Increment(ref _activeUsers);
        try
        {
            if (activeUsers != 1)
                throw new InvalidOperationException("Database classes used the fixture concurrently.");

            // Keep the fixture in use while another scheduled class can enter.
            await Task.Delay(500);
        }
        finally
        {
            Interlocked.Decrement(ref _activeUsers);
        }
    }

    public void Dispose()
    {
        if (_disposed || Volatile.Read(ref _activeUsers) != 0)
            throw new InvalidOperationException("Fixture was disposed twice or while in use.");

        _disposed = true;
    }
}

[CollectionDefinition("Db")]
public class DbCollection : ICollectionFixture<DbFixture> { }
