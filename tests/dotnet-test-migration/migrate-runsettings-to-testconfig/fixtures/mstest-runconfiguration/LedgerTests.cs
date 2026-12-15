using System;
using System.Threading;
using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Inventory.Tests;

[TestClass]
public class LedgerTests
{
    private static int s_active;

    private static void UseSharedLedger()
    {
        int active = Interlocked.Increment(ref s_active);
        try
        {
            Thread.Sleep(400);
            Assert.AreEqual(1, active, "Another test was using the shared ledger at the same time.");
        }
        finally
        {
            Interlocked.Decrement(ref s_active);
        }
    }

    [TestMethod]
    public void Restock_AppendsEntry() => UseSharedLedger();

    [TestMethod]
    public void Sale_AppendsEntry() => UseSharedLedger();

    [TestMethod]
    public void Transfer_AppendsEntry() => UseSharedLedger();

    [TestMethod]
    public void Ledger_UsesConfiguredRegion()
        => Assert.AreEqual("eu-west", Environment.GetEnvironmentVariable("INVENTORY_REGION"));
}
