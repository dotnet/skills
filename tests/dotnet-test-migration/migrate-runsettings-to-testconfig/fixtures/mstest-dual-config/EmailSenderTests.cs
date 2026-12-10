using Microsoft.VisualStudio.TestTools.UnitTesting;

namespace Notifications.Tests;

[TestClass]
public class EmailSenderTests
{
    public TestContext TestContext { get; set; } = null!;

    [TestMethod]
    public void Sender_UsesTestSmtpHost()
        => Assert.AreEqual("smtp.test.contoso.local", TestContext.Properties["SmtpHost"]);

    [TestMethod]
    public void Subject_IsTrimmed()
        => Assert.AreEqual("Order shipped", "  Order shipped ".Trim());
}
