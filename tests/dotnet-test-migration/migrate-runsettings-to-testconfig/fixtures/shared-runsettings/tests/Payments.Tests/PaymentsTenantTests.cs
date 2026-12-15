using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Payments.Tests;

[TestClass]
public class PaymentsTenantTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void UsesTestTenant()
        => Assert.AreEqual("contoso-test", TestContext.Properties["TenantId"]);
}
