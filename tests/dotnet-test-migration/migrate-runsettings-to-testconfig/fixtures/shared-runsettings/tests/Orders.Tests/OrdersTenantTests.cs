using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Orders.Tests;

[TestClass]
public class OrdersTenantTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void UsesTestTenant()
        => Assert.AreEqual("contoso-test", TestContext.Properties["TenantId"]);
}
