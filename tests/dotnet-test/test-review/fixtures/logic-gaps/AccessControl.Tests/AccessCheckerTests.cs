using Microsoft.VisualStudio.TestTools.UnitTesting;
using AccessControl;

namespace AccessControl.Tests;

[TestClass]
public sealed class AccessCheckerTests
{
    [TestMethod]
    public void GetPermission_Admin_CanReadAndWrite()
    {
        var checker = new AccessChecker();
        var perm = checker.GetPermission(Role.Admin, "documents/report.pdf");
        Assert.IsTrue(perm.CanRead);
        Assert.IsTrue(perm.CanWrite);
    }

    [TestMethod]
    public void GetPermission_Admin_SystemResource_CanReadAndWrite()
    {
        var checker = new AccessChecker();
        var perm = checker.GetPermission(Role.Admin, "sys/config");
        Assert.IsTrue(perm.CanRead);
        Assert.IsTrue(perm.CanWrite);
    }

    [TestMethod]
    public void GetPermission_Editor_NormalResource_CanReadAndWrite()
    {
        var checker = new AccessChecker();
        var perm = checker.GetPermission(Role.Editor, "documents/report.pdf");
        Assert.IsTrue(perm.CanRead);
        Assert.IsTrue(perm.CanWrite);
    }

    [TestMethod]
    public void GetPermission_User_NormalResource_CanRead()
    {
        var checker = new AccessChecker();
        var perm = checker.GetPermission(Role.User, "documents/report.pdf");
        Assert.IsTrue(perm.CanRead);
    }

    [TestMethod]
    public void GetPermission_NullResource_Throws()
    {
        var checker = new AccessChecker();
        Assert.ThrowsExactly<ArgumentNullException>(
            () => checker.GetPermission(Role.Admin, null!));
    }

    [TestMethod]
    public void CanPerform_AdminRead_ReturnsTrue()
    {
        var checker = new AccessChecker();
        Assert.IsTrue(checker.CanPerform(Role.Admin, "documents/report.pdf", false));
    }

    [TestMethod]
    public void CanPerform_UserReadNormal_ReturnsTrue()
    {
        var checker = new AccessChecker();
        Assert.IsTrue(checker.CanPerform(Role.User, "documents/report.pdf", false));
    }

    [TestMethod]
    public void ElevateRole_EditorToAdmin_WithValidToken()
    {
        var checker = new AccessChecker();
        var result = checker.ElevateRole(Role.Editor, "ELEVATE-ADMIN");
        Assert.AreEqual(Role.Admin, result);
    }

    [TestMethod]
    public void ElevateRole_UserToEditor_WithValidToken()
    {
        var checker = new AccessChecker();
        var result = checker.ElevateRole(Role.User, "ELEVATE-EDITOR");
        Assert.AreEqual(Role.Editor, result);
    }
}
