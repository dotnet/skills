using Leasing;

// The literal caller the original code allowed; it must still compile against the migrated LeaseRenewer.
public static class OriginalCaller
{
    public static LeaseRenewer Create() => new LeaseRenewer();
}
